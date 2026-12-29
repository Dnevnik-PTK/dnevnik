# Дневник ПТК

Веб-дневник для студентов Политехнического колледжа НовГУ: расписание занятий с портала `portal.novsu.ru`, раздел «Изменения в расписании» (замены) и сопутствующие данные.

## Состав репозитория

| Файл | Назначение |
|---|---|
| `index.html` | Клиент (одностраничный дневник). Публикуется через GitHub Pages. В коде указан адрес API `RENDER_URL = https://dnevnik-1.onrender.com`. |
| `server.js` | Node.js-сервер API (Express). Запущен на Render как сервис `dnevnik-1`. |
| `mirror.js` | Краулер портала НовГУ для GitHub Actions: обходит страницы расписания и замен, скачивает xls/docx и собирает манифест. |
| `.github/workflows/mirror.yml` | Workflow `mirror-portal`: запускает `mirror.js` каждые 15 минут (и при изменении `mirror.js` / самого workflow) и публикует результат в ветку `data`. |
| `package.json` | Зависимости сервера: `express`, `node-fetch`, `xlsx`. |

Ветка `data` — не для правок вручную: её целиком перезаписывает workflow. В ней лежат:

- `manifest.json` — список страниц и файлов зеркала (`key`, `sha1`, `url`, `size`, `contentType`, `kind`);
- `mirror/<sha1>` — содержимое страниц (HTML) и файлов (xls/docx).

## Как устроена загрузка расписаний

Прямое подключение с серверов Render к `portal.novsu.ru` блокируется (TCP-таймаут), поэтому сервер работает через зеркало:

1. GitHub Actions (у него доступ к порталу есть) каждые 15 минут запускает `mirror.js`.
2. Тот обходит «Среднее профессиональное образование», разделы расписаний и «Изменения в расписании» (ПТК), скачивает найденные `.xls`/`.xlsx` и `/file/<id>` в ветку `data`.
3. `server.js` при запросе клиента отдаёт данные из памяти, а если их нет — тянет с портала. Когда прямой канал недоступен, он автоматически читает из ветки `data` (`raw.githubusercontent.com`), ключ — sha1 нормализованного URL портала (без `rnd`-параметров и т.п.), такой же, как в `mirror.js`.

Кэш в памяти сервера: расписания — 6 часов, замены — 10 минут; периодическая синхронизация — каждые 10 минут.

## HTTP API

- `GET /api/schedule/:group` — расписание группы (например, `/api/schedule/5952`): `{ group, sheet, fileName, rows, merges, groupColIdx, headerRowIdx, cachedAt }`.
- `GET /api/changes-list` — список последних замен ПТК: `{ files: [{ title, url }], cached, stale }`.
- `GET /api/changes?url=<ссылка на портал>&title=<дата>` — сам файл замены (docx), отдаётся как `application/octet-stream` с заголовком `X-File-Title`.
- `GET /ping` — состояние сервера: размер кэшей, время синхронизации, `novsuTransport` (режим `direct` / `translate-proxy` / `github-mirror`, ошибки, счётчики запросов и успехов), память.

## Переменные окружения сервера

| Переменная | По умолчанию | Описание |
|---|---|---|
| `PORT` | `3000` | Порт (Render задаёт сам). |
| `NOVSU_MIRROR_BASE` | `https://raw.githubusercontent.com/Dnevnik-PTK/dnevnik/data` | База зеркала (ветка `data`). |
| `NOVSU_FORCE_PROXY` | — | Принудительно включить обходной транспорт, минуя прямой запрос к порталу (для отладки). |

## Деплой и диагностика

- **Фронтенд:** GitHub Pages из ветки `main` (`index.html`).
- **Сервер:** Render, сервис `dnevnik-1` (`https://dnevnik-1.onrender.com`). После изменения `server.js` нужен деплой сервиса на Render (Manual Deploy → Deploy latest commit либо авто-деплой, если он включён). Бесплатный инстанс засыпает при простое — первый запрос может занять до ~50 секунд.
- **Проверка после деплоя:**
  - `GET https://dnevnik-1.onrender.com/ping` — должно быть `novsuTransport.mode = "github-mirror"`, `cachedGroupsCount > 0`;
  - `GET https://dnevnik-1.onrender.com/api/schedule/5952` — `200` и непустые `rows`;
  - `GET https://dnevnik-1.onrender.com/api/changes-list` — список дат;
  - `GET https://dnevnik-1.onrender.com/api/changes?url=https%3A%2F%2Fportal.novsu.ru%2Ffile%2F2507370` — файл замены.
- Если зеркало устарело: Actions → `mirror-portal` → Run workflow (или дождаться планового запуска), затем обновить ветку `data` — сервер подхватит изменения при следующей синхронизации/истечении кэша.

## Локальный запуск

```bash
npm install
node server.js
# сервер: http://localhost:3000
```

Проверить работу через зеркало без доступа к порталу:

```bash
NOVSU_FORCE_PROXY=1 node server.js
```
