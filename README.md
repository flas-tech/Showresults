# HorseShowing Placings + Points (Public) — with Live Log UI

This repo adds a **live log panel** to the UI using **Server-Sent Events (SSE)** so you can watch
each step as it runs (fetch show page → find PDFs → download → parse rows).

## Install & Run

```bash
npm install
npm start
```

Server runs at: `http://localhost:8787`

## Use
Open `index.html` in your browser and click **Run**.

## API (for debugging)

- Create job:
  - `POST /api/jobs` body: `{ "showId": "13374" }`
- Stream logs:
  - `GET /api/jobs/:jobId/events` (SSE)
- Fetch result:
  - `GET /api/jobs/:jobId`

## Points
Points are computed from placings using a default mapping (1st–6th). Edit `DEFAULT_POINTS` in `server.js`.
