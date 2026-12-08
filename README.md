# AeroTrip — Мультипоиск авиабилетов и сложных маршрутов

Сайт: https://severoff03.github.io/AeroTrip/

## Источники данных
- **Прямые переходы без API-ключей:** Aviasales, Google Flights и Trip.com (включая сложные маршруты / Open-jaw и отдельные плечи).
- **Живые цены и рейсы прямо на сайте:** подключаются через Cloudflare Worker прокси в папке [`worker/`](./worker/index.js) с официальными API:
  - **Travelpayouts / Aviasales Data API v3** (`TRAVELPAYOUTS_TOKEN`) — бесплатный токен, реальные цены и календарь.
  - **SerpAPI Google Flights** (`SERPAPI_KEY`) — живое расписание, пересадки и нативный multi-city.

## Развёртывание прокси (`worker/`)
```bash
cd worker
npx wrangler deploy
npx wrangler secret put TRAVELPAYOUTS_TOKEN
# опционально для живого расписания и пересадок Google Flights:
npx wrangler secret put SERPAPI_KEY
```
После деплоя нажмите **«Подключить живые цены (API)»** в шапке сайта и вставьте полученный `https://...workers.dev` URL.
