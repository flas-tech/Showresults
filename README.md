# HorseShowing Placings + Points (Public)

This repo is a small test harness that:
1) Loads a public show page on horseshowing.com (example: `show.php?show=13374`)
2) Finds **result PDFs** linked on that page
3) Downloads/parses those PDFs and extracts **placings + horse + rider + owner**
4) Computes **points** from placing with a configurable mapping

> ⚠️ Notes:
> - This targets **publicly accessible** pages/files only. No login, no bypassing access controls.
> - Be polite: low request rate, caching enabled in `server.js`.
> - PDF formats vary; you may need to tune the parser for a specific series.

## Requirements
- Node.js 18+ recommended

## Install & Run

```bash
npm install
npm start
```

Server runs at: `http://localhost:8787`

## Test in Browser
Open `index.html` in your browser, enter a Show ID, click **Fetch**.

## Test via curl

```bash
curl "http://localhost:8787/api/show/13374/placings"
```

## Points rules
Edit `DEFAULT_POINTS` in `server.js`:

```js
const DEFAULT_POINTS = { "1st": 10, "2nd": 6, "3rd": 4, "4th": 2, "5th": 1, "6th": 0.5 };
```

If your show/league provides an official “points” table somewhere (HTML/PDF), you can:
- scrape that points value directly, or
- compute points as done here.

## Repo structure

```
.
├── index.html
├── server.js
├── package.json
└── README.md
```
