# 满天星 · 同学地图 (Classmate Map)

- **Goal:** A social app built on a map. See on a globe or map where your friends are, tap a face to open the profile and chat; when you want to meet, find a place and see the route without leaving the conversation. V2 entry (form B) for 高德空间智能开发者大赛
- **Live:** https://192.144.181.16 (demo account `demo` / `demo1234`)
- **Status:** active <!-- active / promoted / archived -->
- **Deadline:** 2026-12-27 24:00 China time

## Run

Needs Node 22.13 or later. There are no packages to install.

```sh
cp .env.example .env   # then add the Amap keys
npm start              # http://127.0.0.1:5180
npm test
```

Without Amap keys the globe, profiles and chat work; the Amap map and place search do not. Data is stored in `data/app.db`.

The assistant (小图) uses any OpenAI-compatible model that supports tool calls; set the three `LLM_` values in `.env`. Without them it understands only a few simple sentence patterns. Everyone signs in with an account and password. The public demo account (`demo` / `demo1234`) opens a private copy of a sample class with 24 invented friends, three groups and some messages (`src/sample.js`); copies are deleted after 7 days. There is no password recovery.

There are two themes, 星轨 and 柠檬信号; the round button on the map page or 我的 → 切换风格 switches between them.

## Deploy

`deploy/` holds a Docker Compose file and a Caddyfile. On the server, one folder needs `compose.yml`, `Caddyfile`, `app/` (this project's `package.json` and `src/`), an empty `data/` owned by user 1000, and `.env` with the keys plus `SITE=<public IP>` and `DOMAIN=<domain pointing to it>`. Then run `docker compose up -d`. Caddy gets the HTTPS certificate itself, which needs port 443 open to the internet.

## Result

<!-- Fill in at the deadline: what happened, what I learned, promote / archive / delete -->
