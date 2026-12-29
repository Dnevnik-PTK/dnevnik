'use strict';

// Зеркало расписаний НовГУ для сервера Render.
// Запускается в GitHub Actions (у раннеров есть доступ к portal.novsu.ru),
// обходит раздел /univer/timetable/spo/, скачивает HTML-страницы, xls-файлы
// расписаний и файлы замен (/file/<id>) и раскладывает их в каталог:
//
//   mirror/<sha1(cacheKey(url))>   — содержимое ответа
//   manifest.json                  — карта sha1 → ключ/URL/размер/тип
//
// Сервер на Render при недоступности прямого канала берёт файлы из ветки
// data этого же репозитория по адресу
//   https://raw.githubusercontent.com/Dnevnik-PTK/dnevnik/data/mirror/<sha1>
// и вычисляет такой же sha1 из нормализованного URL.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const OUT_DIR = process.argv[2] || 'mirror-out';

const ORIGIN = 'https://portal.novsu.ru';
const SEEDS = [
    `${ORIGIN}/univer/timetable/spo/`,
    `${ORIGIN}/univer/timetable/spo/i.1473214/`,
    `${ORIGIN}/univer/timetable/spo/i.1473214/?id=1473211`
];
const PAGE_PREFIX = '/univer/timetable/spo';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const MAX_PAGES = 800;
const MAX_BINARIES = 1500;
const PAGE_CONCURRENCY = 4;
const BIN_CONCURRENCY = 6;
const PAGE_TIMEOUT_MS = 20000;
const BIN_TIMEOUT_MS = 30000;

// Должна совпадать с novsuCacheKey() в server.js
function cacheKey(rawUrl) {
    try {
        let u = new URL(String(rawUrl || ''));

        const host = u.hostname.toLowerCase();

        if (host.endsWith('.translate.goog')) {
            const base = host
                .slice(0, -'.translate.goog'.length)
                .replace(/-novsu-ru$/, '');

            u = new URL(`${u.pathname}${u.search}${u.hash}`, `https://${base.replace(/-/g, '.')}.novsu.ru`);
        }

        const params = new URLSearchParams(u.search);

        ['rnd', 'r', '_', '_x_tr_sl', '_x_tr_tl', '_x_tr_hl', '_x_tr_pto', '_x_tr_hist', '_x_tr_enc']
            .forEach(k => params.delete(k));

        const pairs = [...params.entries()]
            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
        const qs = new URLSearchParams(pairs).toString();
        const pathname = u.pathname.replace(/\/{2,}/g, '/');

        return `${u.origin}${pathname}${qs ? '?' + qs : ''}`;
    } catch (e) {
        return String(rawUrl || '');
    }
}

function sha1(s) {
    return crypto.createHash('sha1').update(s).digest('hex');
}

function extractLinks(html, baseUrl) {
    const links = [];
    const regex = /<a\s+[^>]*href=(?:["']([^"']+)["']|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
    let m;

    while ((m = regex.exec(html)) !== null) {
        const rawHref = (m[1] || m[2] || '').replace(/&amp;/g, '&').trim();
        const text = (m[3] || '')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

        if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:')) continue;

        try {
            links.push({ url: new URL(rawHref, baseUrl).href, text });
        } catch (e) {}
    }

    return links;
}

async function fetchWithTimeout(url, timeoutMs) {
    return fetch(url, {
        headers: {
            'User-Agent': UA,
            'Accept': '*/*',
            'Accept-Language': 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7'
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs)
    });
}

async function mapPool(items, concurrency, fn) {
    const results = new Array(items.length);
    let next = 0;

    async function worker() {
        for (;;) {
            const i = next++;
            if (i >= items.length) return;
            try {
                results[i] = await fn(items[i], i);
            } catch (e) {
                results[i] = { error: e && e.message ? e.message : String(e) };
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, items.length || 1) }, worker));
    return results;
}

function isBinaryUrl(u) {
    return /\.(xls|xlsx)$/i.test(u.pathname) || /^\/file\/\d+/i.test(u.pathname);
}

function isJunkPageUrl(u) {
    return /['"%]/.test(u.pathname + u.search) || /%22|location\.href/i.test(u.href);
}

async function main() {
    const startedAt = Date.now();
    const mirrorDir = path.join(OUT_DIR, 'mirror');
    fs.rmSync(OUT_DIR, { recursive: true, force: true });
    fs.mkdirSync(mirrorDir, { recursive: true });

    const saved = new Map(); // key -> meta
    const discovered = new Set(); // cacheKeys страниц (включая поставленные в очередь)
    const queue = [];
    const binaries = new Map(); // key -> url

    function enqueuePage(url) {
        if (discovered.size >= MAX_PAGES) return;
        const key = cacheKey(url);
        if (discovered.has(key)) return;
        discovered.add(key);
        queue.push({ key, url });
    }

    for (const seed of SEEDS) enqueuePage(seed);

    const pageMeta = new Map();
    let pagesOk = 0;
    let pagesFailed = 0;

    while (queue.length > 0) {
        const batch = queue.splice(0, PAGE_CONCURRENCY);

        await Promise.all(batch.map(async (item) => {
            try {
                const res = await fetchWithTimeout(item.url, PAGE_TIMEOUT_MS);
                if (!res.ok) throw new Error(`HTTP ${res.status}`);

                const buf = Buffer.from(await res.arrayBuffer());
                const contentType = res.headers.get('content-type') || '';

                const hex = sha1(item.key);
                fs.writeFileSync(path.join(mirrorDir, hex), buf);
                saved.set(item.key, {
                    key: item.key,
                    sha1: hex,
                    url: item.url,
                    size: buf.length,
                    contentType,
                    kind: 'page'
                });
                pageMeta.set(item.key, { url: item.url, size: buf.length, status: res.status });
                pagesOk++;

                const html = buf.toString('utf8');

                for (const link of extractLinks(html, item.url)) {
                    let u;
                    try { u = new URL(link.url); } catch (e) { continue; }

                    if (u.hostname.toLowerCase() !== 'portal.novsu.ru') continue;
                    u.hash = '';

                    if (isBinaryUrl(u)) {
                        if (binaries.size >= MAX_BINARIES) continue;
                        const k = cacheKey(u.href);
                        if (!binaries.has(k)) binaries.set(k, u.href);
                        continue;
                    }

                    if (u.pathname.startsWith(PAGE_PREFIX) && !isJunkPageUrl(u)) {
                        enqueuePage(u.href);
                    }
                }
            } catch (e) {
                pagesFailed++;
                pageMeta.set(item.key, { url: item.url, error: e && e.message ? e.message : String(e) });
            }
        }));
    }

    console.log(`[mirror] pages ok=${pagesOk} failed=${pagesFailed} discovered=${discovered.size} binaries=${binaries.size} (${Math.round((Date.now() - startedAt) / 1000)}s)`);

    let binariesOk = 0;
    let binariesFailed = 0;

    const binList = [...binaries.entries()];

    await mapPool(binList, BIN_CONCURRENCY, async ([key, url]) => {
        try {
            const res = await fetchWithTimeout(url, BIN_TIMEOUT_MS);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);

            const buf = Buffer.from(await res.arrayBuffer());
            const contentType = res.headers.get('content-type') || '';

            if (buf.length === 0) throw new Error('empty body');

            // Защита от HTML-страниц ошибок вместо файла
            const head = buf.slice(0, 64).toString('utf8').trimStart().toLowerCase();
            if (head.startsWith('<!doctype') || head.startsWith('<html')) {
                throw new Error('HTML instead of binary');
            }

            const hex = sha1(key);
            fs.writeFileSync(path.join(mirrorDir, hex), buf);
            saved.set(key, {
                key,
                sha1: hex,
                url,
                size: buf.length,
                contentType,
                kind: 'binary'
            });
            binariesOk++;
        } catch (e) {
            binariesFailed++;
            console.warn(`[mirror] binary fail ${url}: ${e && e.message ? e.message : e}`);
        }
    });

    const manifest = {
        generatedAt: new Date().toISOString(),
        source: ORIGIN,
        pages: pagesOk,
        pagesFailed,
        binaries: binariesOk,
        binariesFailed,
        entries: [...saved.values()]
    };

    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 1));

    console.log(`[mirror] binaries ok=${binariesOk} failed=${binariesFailed} total entries=${saved.size} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s`);
}

main().catch((e) => {
    console.error('[mirror] FATAL', e);
    process.exit(1);
});
