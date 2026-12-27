# Classmate Map (同学地图)

- **Goal:** See where classmates live on a globe or map, open their profile, chat, and find a fair place to meet. V2 entry (form B) for 高德空间智能开发者大赛
- **Status:** active <!-- active / promoted / archived -->
- **Deadline:** 2026-12-27 24:00 China time

## Run

Needs Node 22.13 or later. There are no packages to install.

```sh
cp .env.example .env   # then add the Amap keys
npm start              # http://127.0.0.1:5180
npm test
```

Without Amap keys the globe, profiles and chat work; the Amap map and meet-up search do not. Data is stored in `data/app.db`.

## Result

<!-- Fill in at the deadline: what happened, what I learned, promote / archive / delete -->
