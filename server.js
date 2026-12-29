process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const express = require('express');
const fetch = require('node-fetch');
const XLSX = require('xlsx');
const https = require('https');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7'
};

app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

app.use(express.json());

// ================= КЭШ И ЛИМИТЫ ПАМЯТИ =================

const scheduleCache = new Map();
let changesListCache = [];
const changesBufferCache = new Map();

let lastCacheUpdate = null;
let lastSchedulesUpdate = null;
let lastChangesNovsuSyncAt = 0;
let lastSchedulesNovsuSyncAt = 0;
let isSyncing = false;

// In-flight запросы
const pendingSchedules = new Map();
const pendingChangesFiles = new Map();
let pendingChangesList = null;

// Ограничения Render
const MAX_CONCURRENT_DOWNLOADS = 5;
const MAX_FILE_SIZE_BYTES = 15 * 1024 * 1024;
const MAX_CHANGES_CACHE_ITEMS = 10;

const CHANGES_CACHE_TTL_MS = 10 * 60 * 1000;
const SCHEDULES_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SYNC_INTERVAL_MS = 10 * 60 * 1000;

// ================= ОГРАНИЧИТЕЛЬ ЗАПРОСОВ К НОВГУ =================

let activeNovsuRequests = 0;
const novsuRequestQueue = [];

function acquireNovsuSlot() {
    if (activeNovsuRequests < MAX_CONCURRENT_DOWNLOADS) {
        activeNovsuRequests++;
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        novsuRequestQueue.push(resolve);
    });
}

function releaseNovsuSlot() {
    if (novsuRequestQueue.length > 0) {
        const nextResolve = novsuRequestQueue.shift();
        nextResolve();
    } else {
        activeNovsuRequests = Math.max(0, activeNovsuRequests - 1);
    }
}

// ================= ТРАНСПОРТ ДО НОВГУ =================
// Сеть Render не пропускает прямые TCP-соединения к portal.novsu.ru (85.142.15.196).
// Поэтому при недоступности прямого канала все файлы (HTML-страницы, xls, docx замен)
// берутся из зеркала репозитория (ветка data, которую наполняет GitHub Actions
// workflow mirror.yml через mirror.js). Дополнительный фолбэк для HTML — прокси
// Google Translate (для бинарных файлов он не работает: отдаёт 302 на portal).

const TRANSLATE_PROXY_SUFFIX = '.translate.goog';
const GITHUB_MIRROR_BASE = process.env.NOVSU_MIRROR_BASE || 'https://raw.githubusercontent.com/Dnevnik-PTK/dnevnik/data';
const NOVSU_DIRECT_COOLDOWN_MS = 30 * 60 * 1000;
const NOVSU_DIRECT_TIMEOUT_MS = 6000;
const NOVSU_PROXY_TIMEOUT_MS = 25000;

let novsuDirectBlockedUntil = 0;

// Для локальной проверки прокси-режима: NOVSU_FORCE_PROXY=1
if (process.env.NOVSU_FORCE_PROXY === '1') {
    novsuDirectBlockedUntil = Date.now() + 365 * 24 * 60 * 60 * 1000;
}

const novsuTransport = {
    mode: process.env.NOVSU_FORCE_PROXY === '1' ? 'translate-proxy' : 'direct',
    directFailures: 0,
    proxyRequests: 0,
    proxyFailures: 0,
    mirrorRequests: 0,
    mirrorFailures: 0,
    lastDirectError: null,
    lastProxyError: null,
    lastMirrorError: null,
    lastDirectSuccessAt: null,
    lastProxySuccessAt: null,
    lastMirrorSuccessAt: null
};

function novsuDirectBlocked() {
    return Date.now() < novsuDirectBlockedUntil;
}

function isTranslateProxyUrl(url) {
    try {
        return new URL(url).hostname.toLowerCase().endsWith(TRANSLATE_PROXY_SUFFIX);
    } catch (e) {
        return false;
    }
}

function toTranslateProxy(rawUrl) {
    const u = new URL(rawUrl);

    if (u.hostname.toLowerCase().endsWith(TRANSLATE_PROXY_SUFFIX)) {
        return u.href;
    }

    const params = new URLSearchParams(u.search);
    params.delete('_x_tr_sl');
    params.delete('_x_tr_tl');
    params.delete('_x_tr_hl');
    params.set('_x_tr_sl', 'ru');
    params.set('_x_tr_tl', 'en');
    params.set('_x_tr_hl', 'en');

    const proxyHost = u.hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-') + TRANSLATE_PROXY_SUFFIX;

    return `https://${proxyHost}${u.pathname}?${params.toString()}`;
}

// Обратное преобразование: ссылки из проксированного HTML снова указывают на portal.novsu.ru
function fromTranslateProxy(rawUrl) {
    let u;

    try {
        u = new URL(rawUrl);
    } catch (e) {
        return String(rawUrl || '');
    }

    const host = u.hostname.toLowerCase();

    if (!host.endsWith(TRANSLATE_PROXY_SUFFIX)) {
        return u.href;
    }

    // portal-novsu-ru.translate.goog → portal.novsu.ru
    const base = host
        .slice(0, -TRANSLATE_PROXY_SUFFIX.length)
        .replace(/-novsu-ru$/, '');

    const targetHost = `${base.replace(/-/g, '.')}.novsu.ru`;

    const params = new URLSearchParams(u.search);

    ['_x_tr_sl', '_x_tr_tl', '_x_tr_hl', '_x_tr_pto', '_x_tr_hist', '_x_tr_enc']
        .forEach(k => params.delete(k));

    const qs = params.toString();

    return `https://${targetHost}${u.pathname}${qs ? '?' + qs : ''}${u.hash}`;
}

// Ключ для дедупликации файлов: убираем случайный rnd и параметры прокси,
// сортируем query-параметры и схлопываем двойные слэши в пути
// (portal отдаёт ссылки вида /i.1473214//?id=...). Должен совпадать с cacheKey() в mirror.js.
function novsuCacheKey(rawUrl) {
    try {
        const u = new URL(fromTranslateProxy(rawUrl));
        const params = new URLSearchParams(u.search);

        ['rnd', 'r', '_', '_x_tr_sl', '_x_tr_tl', '_x_tr_hl', '_x_tr_pto', '_x_tr_hist', '_x_tr_enc']
            .forEach(k => params.delete(k));

        const pairs = [...params.entries()].sort((a, b) => {
            if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
            return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
        });
        const qs = new URLSearchParams(pairs).toString();
        const pathname = u.pathname.replace(/\/{2,}/g, '/');

        return `${u.origin}${pathname}${qs ? '?' + qs : ''}`;
    } catch (e) {
        return String(rawUrl || '');
    }
}

function isBinaryNovsuUrl(rawUrl) {
    try {
        const u = new URL(fromTranslateProxy(rawUrl));

        return /\.(xls|xlsx)$/i.test(u.pathname) || /^\/file\/\d+/i.test(u.pathname);
    } catch (e) {
        return false;
    }
}

function novsuMirrorFileName(rawUrl) {
    return crypto.createHash('sha1').update(novsuCacheKey(rawUrl)).digest('hex');
}

function novsuMirrorUrl(rawUrl) {
    return `${GITHUB_MIRROR_BASE}/mirror/${novsuMirrorFileName(rawUrl)}`;
}

async function fetchViaGithubMirror(rawUrl, options = {}) {
    let target;

    try {
        target = new URL(fromTranslateProxy(rawUrl));
    } catch (e) {
        throw new Error(`Некорректный URL: ${rawUrl}`);
    }

    if (!/(^|\.)novsu\.ru$/i.test(target.hostname)) {
        throw new Error(`Зеркало хранит только ресурсы novsu.ru (${target.hostname})`);
    }

    const mirrorUrl = novsuMirrorUrl(rawUrl);
    const timeout = Math.max(Number(options.timeout) || 0, NOVSU_PROXY_TIMEOUT_MS);

    novsuTransport.mirrorRequests++;

    try {
        const res = await fetchNovsuRaw(mirrorUrl, { ...options, timeout }, timeout);

        if (!res.ok) {
            console.warn('[MIRROR] В зеркале нет файла:', rawUrl, '→', mirrorUrl, `(HTTP ${res.status})`);
            throw new Error(`В зеркале GitHub нет файла (HTTP ${res.status})`);
        }

        novsuTransport.lastMirrorSuccessAt = new Date().toISOString();

        return res;

    } catch (e) {
        novsuTransport.mirrorFailures++;
        novsuTransport.lastMirrorError = e.message;

        throw new Error(`Зеркало GitHub: ${e.message}`);
    }
}

async function fetchNovsuRaw(url, options = {}, timeout = 12000) {
    await acquireNovsuSlot();

    try {
        return await fetch(url, {
            headers: BROWSER_HEADERS,
            ...options,
            timeout
        });
    } finally {
        releaseNovsuSlot();
    }
}

async function fetchViaTranslateProxy(url, options = {}) {
    const proxyUrl = isTranslateProxyUrl(url) ? url : toTranslateProxy(url);
    const timeout = Math.max(Number(options.timeout) || 0, NOVSU_PROXY_TIMEOUT_MS);

    let lastError = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
        novsuTransport.proxyRequests++;

        try {
            const res = await fetchNovsuRaw(proxyUrl, { ...options, timeout }, timeout);

            if ([429, 500, 502, 503].includes(res.status) && attempt < 2) {
                await new Promise(r => setTimeout(r, 1500));
                continue;
            }

            novsuTransport.lastProxySuccessAt = new Date().toISOString();
            return res;

        } catch (e) {
            lastError = e;
            novsuTransport.proxyFailures++;
            novsuTransport.lastProxyError = e.message;

            if (attempt < 2) {
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }

    throw new Error(
        `НовГУ недоступен: прямой канал — ${novsuTransport.lastDirectError || 'не пробовали'}; ` +
        `прокси — ${lastError ? lastError.message : 'ошибка ответа'}`
    );
}

async function fetchNovsu(url, options = {}) {
    let parsedUrl;

    try {
        parsedUrl = new URL(url);
    } catch (e) {
        throw new Error(`Некорректный URL: ${url}`);
    }

    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`Неподдерживаемая схема URL: ${parsedUrl.protocol}`);
    }

    // 1) Ссылка уже ведёт на прокси-домен Google Translate — скачиваем напрямую
    if (isTranslateProxyUrl(url)) {
        return fetchViaTranslateProxy(url, options);
    }

    // 2) Прямой запрос, пока не выяснено, что сеть Render его блокирует
    if (!novsuDirectBlocked()) {
        const timeout = Math.min(Number(options.timeout) || 12000, NOVSU_DIRECT_TIMEOUT_MS);

        try {
            const res = await fetchNovsuRaw(url, { ...options, timeout }, timeout);

            novsuTransport.mode = 'direct';
            novsuTransport.directFailures = 0;
            novsuTransport.lastDirectSuccessAt = new Date().toISOString();

            return res;

        } catch (e) {
            novsuDirectBlockedUntil = Date.now() + NOVSU_DIRECT_COOLDOWN_MS;
            novsuTransport.directFailures++;
            novsuTransport.lastDirectError = e.message;
            novsuTransport.mode = 'translate-proxy';

            console.warn(
                '[NOVSU] Прямое соединение недоступно:', e.message,
                '→ переходим на прокси Google Translate'
            );
        }
    }

    // 3) Фолбэк: зеркало GitHub Actions (ветка data)
    try {
        const res = await fetchViaGithubMirror(url, options);
        novsuTransport.mode = 'github-mirror';
        return res;
    } catch (mirrorError) {
        // Бинарные файлы прокси Google Translate не отдаёт (302 на portal),
        // поэтому через прокси пробуем только HTML-страницы novsu.ru
        if (isBinaryNovsuUrl(url) || !/(^|\.)novsu\.ru$/i.test(parsedUrl.hostname)) {
            throw new Error(
                `НовГУ недоступен: прямой канал — ${novsuTransport.lastDirectError || 'не пробовали'}; ` +
                `зеркало — ${mirrorError.message}`
            );
        }
    }

    // 4) Фолбэк для HTML: прокси Google Translate
    return fetchViaTranslateProxy(url, options);
}

// ================= ДИАГНОСТИКА СОЕДИНЕНИЯ =================

function probeUrl(url) {
    return new Promise((resolve) => {
        const started = Date.now();
        const timings = {};

        let finished = false;
        let overallTimer = null;

        const finish = (result) => {
            if (finished) return;

            finished = true;

            if (overallTimer) {
                clearTimeout(overallTimer);
            }

            resolve({
                url,
                ...result,
                timings,
                totalMs: Date.now() - started
            });
        };

        const req = https.get(url, {
            headers: BROWSER_HEADERS
        }, (response) => {

            timings.ttfbMs = Date.now() - started;

            response.resume();

            response.on('end', () => {
                finish({
                    status: response.statusCode,
                    contentType: response.headers['content-type']
                });
            });

            response.on('error', (err) => {
                finish({
                    error: err.message,
                    code: err.code || null
                });
            });

            response.on('aborted', () => {
                finish({
                    error: 'Response aborted'
                });
            });
        });

        req.on('socket', (socket) => {

            socket.on('lookup', (err, address, family) => {
                timings.dns = {
                    error: err?.message || null,
                    address: address || null,
                    family: family || null,
                    ms: Date.now() - started
                };
            });

            socket.on('connect', () => {
                timings.tcpMs = Date.now() - started;
            });

            socket.on('secureConnect', () => {
                timings.tlsMs = Date.now() - started;
            });
        });

        req.on('error', (err) => {
            finish({
                error: err.message,
                code: err.code || null
            });
        });

        req.setTimeout(15000, () => {
            req.destroy(new Error('Socket timeout'));
        });

        overallTimer = setTimeout(() => {
            req.destroy(new Error('Overall timeout'));
        }, 20000);
    });
}

// ================= ОГРАНИЧЕНИЕ РАЗМЕРА ФАЙЛОВ =================

async function readBufferWithLimit(response, maxBytes = MAX_FILE_SIZE_BYTES) {
    const contentLength = parseInt(
        response.headers.get('content-length') || '0',
        10
    );

    if (contentLength > maxBytes) {
        throw new Error(
            `Файл слишком большой (${Math.round(contentLength / 1024 / 1024)} МБ)`
        );
    }

    const arrayBuffer = await response.arrayBuffer();

    if (arrayBuffer.byteLength > maxBytes) {
        throw new Error(
            `Превышен лимит размера файла (${Math.round(arrayBuffer.byteLength / 1024 / 1024)} МБ)`
        );
    }

    return Buffer.from(arrayBuffer);
}

function enforceChangesCacheLimit() {
    while (changesBufferCache.size > MAX_CHANGES_CACHE_ITEMS) {
        const oldestKey = changesBufferCache.keys().next().value;

        if (!oldestKey) break;

        changesBufferCache.delete(oldestKey);
    }
}

// ================= ПАРСИНГ ССЫЛОК И ТАБЛИЦ =================

function extractLinksFromHtml(html, baseUrl) {
    const links = [];

    const regex = /<a\s+[^>]*href=(?:["']([^"']+)["']|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;

    let m;

    while ((m = regex.exec(html)) !== null) {
        const rawHref = (m[1] || m[2] || '')
            .replace(/&amp;/g, '&')
            .trim();

        const text = (m[3] || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        if (
            !rawHref ||
            rawHref.startsWith('#') ||
            rawHref.startsWith('javascript:')
        ) continue;

        try {
            const fullUrl = fromTranslateProxy(new URL(rawHref, baseUrl).href);

            links.push({
                href: rawHref,
                url: fullUrl,
                text
            });
        } catch (e) {}
    }

    return links;
}

function indexWorkbookGroups(workbook, fileLabel) {
    let count = 0;
    const now = Date.now();

    const labelGroups = String(fileLabel || '')
        .match(/\b([2-9]\d{3}[а-яa-z]*)\b/gi) || [];

    for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];

        const rows = XLSX.utils.sheet_to_json(sheet, {
            header: 1,
            defval: ''
        });

        const merges = sheet['!merges'] || [];

        if (rows.length < 4) continue;

        let foundInSheet = 0;

        for (let r = 0; r < Math.min(30, rows.length); r++) {
            const row = rows[r] || [];

            for (let c = 0; c < row.length; c++) {
                const cellVal = String(row[c] || '').trim();

                const matches = cellVal.match(
                    /(?:^|\D)([2-9]\d{3}[а-яa-z]*)(?=$|\D)/gi
                );

                if (matches) {
                    for (const rawMatch of matches) {
                        const grp = rawMatch
                            .replace(/^[^\d]+/, '')
                            .trim();

                        if (/^202\d$/i.test(grp)) continue;

                        scheduleCache.set(grp, {
                            group: grp,
                            sheet: sheetName,
                            fileName: fileLabel || sheetName,
                            rows,
                            merges,
                            groupColIdx: c,
                            headerRowIdx: r,
                            cachedAt: now
                        });

                        count++;
                        foundInSheet++;
                    }
                }
            }
        }

        const sheetGroups = String(sheetName || '')
            .match(/\b([2-9]\d{3}[а-яa-z]*)\b/gi) || [];

        const fallbackGroups = sheetGroups.length > 0
            ? sheetGroups
            : (labelGroups.length === 1 ? labelGroups : []);

        if (foundInSheet === 0 && fallbackGroups.length > 0) {
            for (const targetGroup of fallbackGroups) {
                if (/^202\d$/i.test(targetGroup)) continue;

                for (let r = 0; r < Math.min(25, rows.length); r++) {
                    const row = rows[r] || [];

                    const c0 = String(row[0] || '')
                        .trim()
                        .toLowerCase();

                    if (c0 === 'понедельник') {
                        const headerRow = Math.max(0, r - 1);

                        if (!rows[headerRow]) rows[headerRow] = [];

                        rows[headerRow][2] = targetGroup;

                        scheduleCache.set(targetGroup, {
                            group: targetGroup,
                            sheet: sheetName,
                            fileName: fileLabel || sheetName,
                            rows,
                            merges,
                            groupColIdx: 2,
                            headerRowIdx: headerRow,
                            cachedAt: now
                        });

                        count++;
                        break;
                    }
                }
            }
        }
    }

    return count;
}

function findGroupInWorkbook(workbook, targetGroup) {
    const cleanTarget = targetGroup.replace(/\s+/g, '');

    for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];

        const rows = XLSX.utils.sheet_to_json(sheet, {
            header: 1,
            defval: ''
        });

        const merges = sheet['!merges'] || [];

        if (rows.length < 4) continue;

        for (let r = 0; r < Math.min(35, rows.length); r++) {
            const row = rows[r] || [];

            for (let c = 0; c < row.length; c++) {
                const cellVal = String(row[c] || '')
                    .replace(/\s+/g, '');

                if (
                    cellVal === cleanTarget ||
                    cellVal.includes(cleanTarget)
                ) {
                    return {
                        rows,
                        merges,
                        groupColIdx: c,
                        headerRowIdx: r,
                        sheet: sheetName
                    };
                }
            }
        }

        for (let r = 0; r < Math.min(25, rows.length); r++) {
            const row = rows[r] || [];

            const c0 = String(row[0] || '')
                .trim()
                .toLowerCase();

            if (c0 === 'понедельник') {
                const headerRow = Math.max(0, r - 1);

                if (!rows[headerRow]) rows[headerRow] = [];

                rows[headerRow][2] = targetGroup;

                return {
                    rows,
                    merges,
                    groupColIdx: 2,
                    headerRowIdx: headerRow,
                    sheet: sheetName
                };
            }
        }
    }

    return null;
}

// ================= ПОИСК ПАПОК И ФАЙЛОВ ЗАМЕН =================

const MONTH_STEMS = [
    { rx: /январ/i, m: 0 },
    { rx: /феврал/i, m: 1 },
    { rx: /март/i, m: 2 },
    { rx: /апрел/i, m: 3 },
    { rx: /\bма[йяюе]\b/i, m: 4 },
    { rx: /июн/i, m: 5 },
    { rx: /июл/i, m: 6 },
    { rx: /август/i, m: 7 },
    { rx: /сентябр/i, m: 8 },
    { rx: /октябр/i, m: 9 },
    { rx: /ноябр/i, m: 10 },
    { rx: /декабр/i, m: 11 },
    // английские названия (на случай, если прокси Google переведёт текст ссылки)
    { rx: /january/i, m: 0 },
    { rx: /february/i, m: 1 },
    { rx: /\bmarch\b/i, m: 2 },
    { rx: /\bapril\b/i, m: 3 },
    { rx: /\bmay\b/i, m: 4 },
    { rx: /\bjune\b/i, m: 5 },
    { rx: /\bjuly\b/i, m: 6 },
    { rx: /august/i, m: 7 },
    { rx: /september/i, m: 8 },
    { rx: /october/i, m: 9 },
    { rx: /november/i, m: 10 },
    { rx: /december/i, m: 11 }
];

function parseMonthFolderScore(text) {
    const clean = String(text || '').trim();

    let monthIdx = -1;

    for (const item of MONTH_STEMS) {
        if (item.rx.test(clean)) {
            monthIdx = item.m;
            break;
        }
    }

    if (monthIdx === -1) return null;

    const yearMatch = clean.match(/\b(20\d{2})\b/);

    const year = yearMatch
        ? parseInt(yearMatch[1], 10)
        : new Date().getFullYear();

    return year * 12 + monthIdx;
}

function collectDateFilesFromLinks(links, targetArray) {
    for (const link of links) {
        if (
            /\d{1,2}\.\d{1,2}\.\d{2,4}\s*-\s*\d{1,2}\.\d{1,2}\.\d{2,4}/
                .test(link.text)
        ) continue;

        const dateMatch = link.text.match(
            /\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b/
        );

        if (!dateMatch) continue;

        const d = parseInt(dateMatch[1], 10);
        const m = parseInt(dateMatch[2], 10) - 1;

        let y = parseInt(dateMatch[3], 10);

        if (y < 100) y += 2000;

        const timestamp = new Date(y, m, d).getTime();

        const cleanTitle =
            `${String(d).padStart(2, '0')}.` +
            `${String(m + 1).padStart(2, '0')}.` +
            `${y}`;

        if (
            !targetArray.some(
                f => f.url === link.url || f.title === cleanTitle
            )
        ) {
            targetArray.push({
                title: cleanTitle,
                url: link.url,
                timestamp
            });
        }
    }
}

async function fetchReplacementFilesList() {
    const entryUrls = [
        'https://portal.novsu.ru/univer/timetable/spo/',
        'https://portal.novsu.ru/univer/timetable/spo/i.1473214/?id=1473211'
    ];

    const visitedPages = new Set();
    const allDiscoveredLinks = [];

    let successfulPagesCount = 0;
    let lastNetworkError = null;

    async function scanPage(url) {
        if (!url || visitedPages.has(url)) return [];

        visitedPages.add(url);

        try {
            const res = await fetchNovsu(url, {
                timeout: 10000
            });

            if (!res.ok) {
                lastNetworkError = new Error(
                    `Портал НовГУ ответил кодом ${res.status}`
                );

                return [];
            }

            successfulPagesCount++;

            const html = await res.text();

            const links = extractLinksFromHtml(html, url);

            allDiscoveredLinks.push(...links);

            return links;

        } catch (e) {
            lastNetworkError = e;
            return [];
        }
    }

    for (const url of entryUrls) {
        await scanPage(url);
    }

    if (successfulPagesCount === 0) {
        throw lastNetworkError ||
            new Error('Портал НовГУ недоступен');
    }

    const ptkRootLinks = allDiscoveredLinks.filter(
        l => /^(птк|ptk)$/i.test(l.text.trim())
    );

    for (const ptkLink of ptkRootLinks) {
        await scanPage(ptkLink.url);
    }

    const monthFolders = [];
    const seenFolderUrls = new Set();

    for (const link of allDiscoveredLinks) {
        const score = parseMonthFolderScore(link.text);

        if (
            score !== null &&
            !seenFolderUrls.has(link.url)
        ) {
            seenFolderUrls.add(link.url);

            monthFolders.push({
                title: link.text,
                url: link.url,
                score
            });
        }
    }

    monthFolders.sort((a, b) => b.score - a.score);

    const foldersToScan = monthFolders.slice(0, 2);

    const files = [];

    if (foldersToScan.length > 0) {
        await Promise.allSettled(
            foldersToScan.map(async (folder) => {
                const folderLinks = await scanPage(folder.url);

                collectDateFilesFromLinks(folderLinks, files);
            })
        );
    }

    collectDateFilesFromLinks(allDiscoveredLinks, files);

    files.sort((a, b) => b.timestamp - a.timestamp);

    return files.slice(0, 5).map(f => ({
        title: f.title,
        url: f.url
    }));
}

// ================= КЭШИРОВАНИЕ ЗАМЕН =================

async function downloadChangesFileBuffer(url, title) {
    if (changesBufferCache.has(url)) {
        const cached = changesBufferCache.get(url);

        if (
            Date.now() - cached.fetchedAt <
            CHANGES_CACHE_TTL_MS
        ) {
            return cached;
        }
    }

    if (pendingChangesFiles.has(url)) {
        return pendingChangesFiles.get(url);
    }

    const promise = (async () => {
        try {
            const fileRes = await fetchNovsu(url, {
                timeout: 10000
            });

            if (!fileRes.ok) {
                throw new Error(
                    `Не удалось скачать (${fileRes.status})`
                );
            }

            const buffer = await readBufferWithLimit(fileRes);

            const item = {
                buffer,
                title: title || 'changes.docx',
                fetchedAt: Date.now()
            };

            changesBufferCache.set(url, item);

            enforceChangesCacheLimit();

            return item;

        } catch (err) {
            if (changesBufferCache.has(url)) {
                return changesBufferCache.get(url);
            }

            throw err;
        }
    })();

    pendingChangesFiles.set(url, promise);

    try {
        return await promise;
    } finally {
        if (pendingChangesFiles.get(url) === promise) {
            pendingChangesFiles.delete(url);
        }
    }
}

async function getOrFetchChangesList(forceRefresh = false) {
    const now = Date.now();

    const isFreshWithin30Min =
        changesListCache.length > 0 &&
        (now - lastChangesNovsuSyncAt < CHANGES_CACHE_TTL_MS);

    if (isFreshWithin30Min) {
        return {
            files: changesListCache,
            cached: true,
            stale: false
        };
    }

    if (pendingChangesList) {
        return pendingChangesList;
    }

    const promise = (async () => {
        try {
            const files = await fetchReplacementFilesList();

            if (files.length > 0) {
                changesListCache = files;

                lastChangesNovsuSyncAt = Date.now();

                await Promise.allSettled(
                    files.map(async (f) => {
                        try {
                            await downloadChangesFileBuffer(
                                f.url,
                                f.title
                            );
                        } catch (e) {}
                    })
                );

                return {
                    files: changesListCache,
                    cached: false,
                    stale: false
                };
            }

            if (changesListCache.length > 0) {
                return {
                    files: changesListCache,
                    cached: true,
                    stale: true
                };
            }

            return {
                files: [],
                cached: false,
                stale: false
            };

        } catch (err) {
            if (changesListCache.length > 0) {
                return {
                    files: changesListCache,
                    cached: true,
                    stale: true
                };
            }

            throw err;
        }
    })();

    pendingChangesList = promise;

    try {
        return await promise;
    } finally {
        if (pendingChangesList === promise) {
            pendingChangesList = null;
        }
    }
}

// ================= ЗАГРУЗКА РАСПИСАНИЯ =================

async function fetchAndCacheGroupSchedule(targetGroup) {
    const pagesToScan = [
        'https://portal.novsu.ru/univer/timetable/spo/i.1473214/',
        'https://portal.novsu.ru/univer/timetable/spo/i.1473214/?id=2445999',
        'https://portal.novsu.ru/univer/timetable/spo/'
    ];

    const exactRegex = new RegExp(
        `(^|\\D)${targetGroup}(\\D|$)`
    );

    const prefix3 = targetGroup.slice(0, 3);

    const prefixRegex = new RegExp(
        `(^|\\D)${prefix3}\\d(\\D|$)`
    );

    const candidates = [];
    const seenUrls = new Set();

    await Promise.allSettled(
        pagesToScan.map(async (pageUrl) => {
            try {
                const r = await fetchNovsu(pageUrl, {
                    timeout: 10000
                });

                if (!r.ok) return;

                const html = await r.text();

                const links = extractLinksFromHtml(
                    html,
                    pageUrl
                );

                for (const link of links) {
                    const combined =
                        `${link.text} ${decodeURIComponent(link.url)}`;

                    const key = novsuCacheKey(link.url);

                    if (
                        /\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/
                            .test(link.text)
                    ) continue;

                    if (
                        link.text.trim() === targetGroup ||
                        exactRegex.test(combined)
                    ) {
                        if (!seenUrls.has(key)) {
                            candidates.unshift(link);
                            seenUrls.add(key);
                        }

                    } else if (
                        prefix3.length === 3 &&
                        prefixRegex.test(combined)
                    ) {
                        if (!seenUrls.has(key)) {
                            candidates.push(link);
                            seenUrls.add(key);
                        }
                    }
                }

            } catch (e) {}
        })
    );

    for (const cand of candidates) {
        try {
            const fileRes = await fetchNovsu(cand.url, {
                timeout: 15000
            });

            if (!fileRes.ok) continue;

            const buffer = await readBufferWithLimit(fileRes);

            const headStr = buffer
                .slice(0, 100)
                .toString('utf8')
                .trim()
                .toLowerCase();

            if (
                headStr.startsWith('<!doctype') ||
                headStr.startsWith('<html')
            ) continue;

            const workbook = XLSX.read(buffer, {
                type: 'buffer'
            });

            indexWorkbookGroups(workbook, cand.text);

            if (scheduleCache.has(targetGroup)) {
                return scheduleCache.get(targetGroup);
            }

            const result = findGroupInWorkbook(
                workbook,
                targetGroup
            );

            if (result) {
                if (!result.rows[result.headerRowIdx]) {
                    result.rows[result.headerRowIdx] = [];
                }

                result.rows[result.headerRowIdx][result.groupColIdx] =
                    targetGroup;

                const payload = {
                    group: targetGroup,
                    sheet: result.sheet,
                    fileName: cand.text || result.sheet,
                    rows: result.rows,
                    merges: result.merges,
                    groupColIdx: result.groupColIdx,
                    headerRowIdx: result.headerRowIdx,
                    cachedAt: Date.now()
                };

                scheduleCache.set(targetGroup, payload);

                return payload;
            }

        } catch (e) {}
    }

    return null;
}

function getGroupScheduleWithDedup(targetGroup) {
    if (pendingSchedules.has(targetGroup)) {
        return pendingSchedules.get(targetGroup);
    }

    const promise = (async () => {
        try {
            return await fetchAndCacheGroupSchedule(targetGroup);
        } finally {
            if (pendingSchedules.get(targetGroup) === promise) {
                pendingSchedules.delete(targetGroup);
            }
        }
    })();

    pendingSchedules.set(targetGroup, promise);

    return promise;
}

// ================= ФОНОВАЯ СИНХРОНИЗАЦИЯ =================

async function syncAllDataFromNovsu() {
    if (isSyncing) return;

    isSyncing = true;

    try {

        // 1. Замены проверяем каждые 10 минут (CHANGES_CACHE_TTL_MS)

        const chgFiles = await fetchReplacementFilesList()
            .catch(() => []);

        if (chgFiles.length > 0) {
            changesListCache = chgFiles;

            lastChangesNovsuSyncAt = Date.now();

            const activeUrls = new Set(
                chgFiles.map(f => f.url)
            );

            await Promise.allSettled(
                chgFiles.map(async (f) => {
                    if (changesBufferCache.has(f.url)) return;

                    try {
                        await downloadChangesFileBuffer(
                            f.url,
                            f.title
                        );
                    } catch (e) {}
                })
            );

            for (const cachedUrl of changesBufferCache.keys()) {
                if (!activeUrls.has(cachedUrl)) {
                    changesBufferCache.delete(cachedUrl);
                }
            }

            lastCacheUpdate = new Date().toISOString();
        }

        // 2. Расписания обновляем раз в 6 часов (SCHEDULES_CACHE_TTL_MS)

        const needScheduleSync =
            scheduleCache.size === 0 ||
            (
                Date.now() - lastSchedulesNovsuSyncAt >=
                SCHEDULES_CACHE_TTL_MS
            );

        // В режиме зеркала GitHub все xls качаются с raw.githubusercontent.com (CDN),
        // а не с portal.novsu.ru, поэтому массовая загрузка безопасна
        if (needScheduleSync) {
            const pagesToScan = [
                'https://portal.novsu.ru/univer/timetable/spo/i.1473214/',
                'https://portal.novsu.ru/univer/timetable/spo/i.1473214/?id=2445999',
                'https://portal.novsu.ru/univer/timetable/spo/'
            ];

            const excelUrls = new Map();

            await Promise.allSettled(
                pagesToScan.map(async (pageUrl) => {
                    try {
                        const r = await fetchNovsu(pageUrl, {
                            timeout: 10000
                        });

                        if (!r.ok) return;

                        const html = await r.text();

                        const links = extractLinksFromHtml(
                            html,
                            pageUrl
                        );

                        for (const link of links) {
                            if (
                                /\b\d{1,2}\.\d{1,2}\.\d{2,4}\b/
                                    .test(link.text)
                            ) continue;

                            if (
                                /\b[2-9]\d{3}\b/.test(link.text) ||
                                /\.(xlsx?|xls)($|\?)/i.test(link.url)
                            ) {
                                const key = novsuCacheKey(link.url);

                                if (!excelUrls.has(key)) {
                                    excelUrls.set(key, {
                                        url: link.url,
                                        label: link.text
                                    });
                                }
                            }
                        }

                    } catch (e) {}
                })
            );

            const excelEntries = Array.from(
                excelUrls.values()
            );

            let updatedSchedulesCount = 0;

            await Promise.allSettled(
                excelEntries.map(async ({ url, label }) => {
                    try {
                        const fileRes = await fetchNovsu(url, {
                            timeout: 15000
                        });

                        if (!fileRes.ok) return;

                        const buffer = await readBufferWithLimit(
                            fileRes
                        );

                        const headStr = buffer
                            .slice(0, 100)
                            .toString('utf8')
                            .trim()
                            .toLowerCase();

                        if (
                            headStr.startsWith('<!doctype') ||
                            headStr.startsWith('<html')
                        ) return;

                        const workbook = XLSX.read(buffer, {
                            type: 'buffer'
                        });

                        updatedSchedulesCount +=
                            indexWorkbookGroups(workbook, label);

                    } catch (e) {}
                })
            );

            if (updatedSchedulesCount > 0) {
                lastSchedulesNovsuSyncAt = Date.now();

                lastSchedulesUpdate =
                    new Date().toISOString();

                lastCacheUpdate = lastSchedulesUpdate;
            }
        }

    } catch (err) {
        console.error('[SYNC ERROR]', err.message);

    } finally {
        isSyncing = false;
    }
}

setInterval(
    syncAllDataFromNovsu,
    SYNC_INTERVAL_MS
);

// ================= API РОУТЫ =================

// Диагностика сети

app.get('/api/network-test', async (req, res) => {
    const urls = [
        'https://example.com/',
        'https://portal.novsu.ru/',
        'https://portal.novsu.ru/univer/timetable/spo/',
        'https://portal.novsu.ru/univer/timetable/spo/i.1473214/?id=1473211',
        toTranslateProxy('https://portal.novsu.ru/univer/timetable/spo/'),
        toTranslateProxy('https://portal.novsu.ru/npe/files/_timetable/ptk/5951%205952.xls')
    ];

    const results = [];

    for (const url of urls) {
        results.push(await probeUrl(url));
    }

    res.json({
        timestamp: new Date().toISOString(),
        transport: {
            mode: novsuTransport.mode,
            directBlocked: novsuDirectBlocked(),
            directBlockedUntil: novsuDirectBlockedUntil
                ? new Date(novsuDirectBlockedUntil).toISOString()
                : null,
            ...novsuTransport
        },
        results
    });
});

// Список замен

app.get('/api/changes-list', async (req, res) => {
    try {
        const forceRefresh = req.query.refresh === '1';

        const result = await getOrFetchChangesList(
            forceRefresh
        );

        res.json(result);

    } catch (error) {
        if (changesListCache.length > 0) {
            return res.json({
                files: changesListCache,
                cached: true,
                stale: true
            });
        }

        res.status(500).json({
            error: error.message
        });
    }
});

// Загрузка файла замен

app.get('/api/changes', async (req, res) => {
    try {
        let targetUrl = req.query.url;

        let fileTitle =
            req.query.title || 'changes.docx';

        if (!targetUrl) {
            const listResult = await getOrFetchChangesList(false);

            if (
                !listResult.files ||
                listResult.files.length === 0
            ) {
                return res.status(404).json({
                    error: 'Файлы не найдены'
                });
            }

            targetUrl = listResult.files[0].url;
            fileTitle = listResult.files[0].title;
        }

        const parsedUrl = new URL(targetUrl);

        if (
            !parsedUrl.hostname.endsWith('novsu.ru') &&
            !(
                parsedUrl.hostname.endsWith(TRANSLATE_PROXY_SUFFIX) &&
                /novsu/i.test(parsedUrl.hostname)
            )
        ) {
            return res.status(403).json({
                error: 'Разрешена загрузка только с домена novsu.ru'
            });
        }

        const cachedOrDownloaded =
            await downloadChangesFileBuffer(
                targetUrl,
                fileTitle
            );

        res.setHeader(
            'Content-Type',
            'application/octet-stream'
        );

        res.setHeader(
            'X-File-Title',
            encodeURIComponent(
                cachedOrDownloaded.title || fileTitle
            )
        );

        res.send(cachedOrDownloaded.buffer);

    } catch (error) {
        res.status(500).json({
            error: error.message
        });
    }
});

// Расписание группы

app.get('/api/schedule/:group', async (req, res) => {
    try {
        const targetGroup = String(
            req.params.group || ''
        ).trim();

        if (!targetGroup) {
            return res.status(400).json({
                error: 'Не указана группа'
            });
        }

        if (scheduleCache.has(targetGroup)) {
            const cachedEntry =
                scheduleCache.get(targetGroup);

            const age = Date.now() -
                (
                    cachedEntry.cachedAt ||
                    lastSchedulesNovsuSyncAt ||
                    0
                );

            if (age < SCHEDULES_CACHE_TTL_MS) {
                return res.json(cachedEntry);
            }
        }

        const payload =
            await getGroupScheduleWithDedup(targetGroup);

        if (payload) {
            return res.json(payload);
        }

        if (scheduleCache.has(targetGroup)) {
            return res.json(
                scheduleCache.get(targetGroup)
            );
        }

        return res.status(404).json({
            error: `Группа ${targetGroup} не найдена`
        });

    } catch (error) {
        const targetGroup = String(
            req.params.group || ''
        ).trim();

        if (scheduleCache.has(targetGroup)) {
            return res.json(
                scheduleCache.get(targetGroup)
            );
        }

        res.status(500).json({
            error: error.message
        });
    }
});

// Статистика сервера

app.get('/ping', (req, res) => {
    const mem = process.memoryUsage();

    const stats = {
        status: 'ok',

        cachedGroupsCount: scheduleCache.size,

        changesFilesInRam: changesBufferCache.size,

        inFlightSchedules: pendingSchedules.size,

        activeNovsuRequests,

        queuedNovsuRequests: novsuRequestQueue.length,

        lastCacheUpdate,

        lastSchedulesUpdate,

        novsuTransport: {
            mode: novsuTransport.mode,
            directBlocked: novsuDirectBlocked(),
            directFailures: novsuTransport.directFailures,
            proxyRequests: novsuTransport.proxyRequests,
            proxyFailures: novsuTransport.proxyFailures,
            lastDirectError: novsuTransport.lastDirectError,
            lastProxyError: novsuTransport.lastProxyError,
            mirrorRequests: novsuTransport.mirrorRequests,
            mirrorFailures: novsuTransport.mirrorFailures,
            lastMirrorError: novsuTransport.lastMirrorError,
            lastDirectSuccessAt: novsuTransport.lastDirectSuccessAt,
            lastProxySuccessAt: novsuTransport.lastProxySuccessAt,
            lastMirrorSuccessAt: novsuTransport.lastMirrorSuccessAt
        },

        heapUsedMB:
            Math.round(
                (mem.heapUsed / 1024 / 1024) * 10
            ) / 10,

        rssMB:
            Math.round(
                (mem.rss / 1024 / 1024) * 10
            ) / 10,

        memoryUsage: mem
    };

    res.setHeader(
        'Content-Type',
        'application/json; charset=utf-8'
    );

    res.send(
        JSON.stringify(stats, null, 2) + '\n'
    );
});

// ================= ЗАПУСК СЕРВЕРА =================

app.listen(PORT, () => {
    console.log(
        `PTK Schedule Server running on port ${PORT}`
    );

    syncAllDataFromNovsu();
});
