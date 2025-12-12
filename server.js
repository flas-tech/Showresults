// server.js
import express from "express";
import cors from "cors";
import axios from "axios";
import * as cheerio from "cheerio";
import pdf from "pdf-parse";

const app = express();
app.use(cors());
app.use(express.json());

const BASE = "https://www.horseshowing.com";

// --- small in-memory cache (reduce load) ---
const cache = new Map(); // url -> { ts, data }
const CACHE_TTL_MS = 5 * 60 * 1000;

function cacheGet(url) {
  const hit = cache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    cache.delete(url);
    return null;
  }
  return hit.data;
}

function cacheSet(url, data) {
  cache.set(url, { ts: Date.now(), data });
}

function absolutize(href) {
  if (!href) return null;
  if (href.startsWith("http://") || href.startsWith("https://")) return href;
  if (href.startsWith("//")) return "https:" + href;
  if (href.startsWith("/")) return BASE + href;
  return BASE + "/" + href;
}

async function fetchHtml(url) {
  const cached = cacheGet(url);
  if (cached) return cached;

  const resp = await axios.get(url, {
    timeout: 25000,
    headers: { "User-Agent": "BarnPilotScraper/1.0 (contact: you@example.com)" },
    validateStatus: (s) => s >= 200 && s < 400,
  });

  cacheSet(url, resp.data);
  return resp.data;
}

async function fetchPdfText(url) {
  const cached = cacheGet(url);
  if (cached) return cached;

  const resp = await axios.get(url, {
    timeout: 30000,
    responseType: "arraybuffer",
    headers: { "User-Agent": "BarnPilotScraper/1.0 (contact: you@example.com)" },
    validateStatus: (s) => s >= 200 && s < 400,
  });

  const data = await pdf(Buffer.from(resp.data));
  const text = data.text || "";
  cacheSet(url, text);
  return text;
}

// Common points scale (adjust per your rules)
const DEFAULT_POINTS = {
  "1st": 10,
  "2nd": 6,
  "3rd": 4,
  "4th": 2,
  "5th": 1,
  "6th": 0.5,
};

function normalizeSpace(s) {
  return String(s).replace(/\s+/g, " ").trim();
}

function isNumericToken(t) {
  return /^\d+$/.test(t);
}

function isNumberLike(t) {
  return /^\d+(\.\d+)?$/.test(t);
}

/**
 * Parses a single placing row from “USEF Class Results” style PDFs.
 * This is heuristic and may need tuning per PDF layout.
 */
function parsePlacingLine(line) {
  const tokens = normalizeSpace(line).split(" ");
  if (tokens.length < 10) return null;

  const place = tokens[0];
  const entry = tokens[1];

  if (!/^\d+(st|nd|rd|th)$/.test(place)) return null;
  if (!/^\d+$/.test(entry)) return null;

  // Parse from right to left: money, score, riderNo, riderId+name, ownerId+name, remaining horse name
  let i = tokens.length - 1;

  const money = isNumberLike(tokens[i]) ? tokens[i--] : null;
  if (!money) return null;

  const score = isNumberLike(tokens[i]) ? tokens[i--] : null;
  if (!score) return null;

  const riderNo = isNumericToken(tokens[i]) ? tokens[i--] : null;
  if (!riderNo) return null;

  const riderNameTokens = [];
  while (i >= 0 && !isNumericToken(tokens[i])) {
    riderNameTokens.unshift(tokens[i]);
    i--;
  }
  if (i < 0) return null;
  const riderId = tokens[i--];
  const riderName = normalizeSpace(riderNameTokens.join(" "));
  if (!riderName) return null;

  const ownerNameTokens = [];
  while (i >= 0 && !isNumericToken(tokens[i])) {
    ownerNameTokens.unshift(tokens[i]);
    i--;
  }
  if (i < 0) return null;
  const ownerId = tokens[i--];
  const ownerName = normalizeSpace(ownerNameTokens.join(" "));
  if (!ownerName) return null;

  const horseTokens = tokens.slice(2, i + 1);
  const horseName = normalizeSpace(horseTokens.join(" "));
  if (!horseName) return null;

  return {
    place,
    entry,
    horseName,
    ownerName,
    riderName,
    score: Number(score),
    money: Number(money),
    // IDs are parsed but not returned (keep payload clean)
    _ownerId: ownerId,
    _riderId: riderId,
    _riderNo: riderNo,
  };
}

function computePoints(place, pointsMap = DEFAULT_POINTS) {
  return pointsMap[place] ?? 0;
}

function extractPlacingsFromPdfText(pdfText) {
  const lines = String(pdfText)
    .split("\n")
    .map((l) => normalizeSpace(l))
    .filter(Boolean);

  const placings = [];
  for (const line of lines) {
    if (!/^\d+(st|nd|rd|th)\s+\d+\s+/.test(line)) continue;

    const parsed = parsePlacingLine(line);
    if (parsed) {
      placings.push({
        place: parsed.place,
        points: computePoints(parsed.place),
        horseName: parsed.horseName,
        riderName: parsed.riderName,
        ownerName: parsed.ownerName,
        score: parsed.score,
        money: parsed.money,
      });
    }
  }
  return placings;
}

async function scrapeShowResultPdfs(showId) {
  const showUrl = `${BASE}/show.php?show=${showId}`;
  const html = await fetchHtml(showUrl);
  const $ = cheerio.load(html);

  const links = [];
  $("a").each((_, a) => {
    const text = normalizeSpace($(a).text());
    const href = $(a).attr("href");
    if (!href) return;
    const url = absolutize(href);
    if (!url) return;
    links.push({ text, url });
  });

  // Filter likely results PDFs (tune keywords as needed)
  const pdfs = links.filter(
    (l) =>
      /\.pdf(\?|$)/i.test(l.url) &&
      /(results|class results|placings|placing|composite|usef)/i.test(l.text)
  );

  // De-dupe by URL
  const seen = new Set();
  return pdfs.filter((p) => (seen.has(p.url) ? false : (seen.add(p.url), true)));
}

// GET /api/show/:showId/placings
app.get("/api/show/:showId/placings", async (req, res) => {
  try {
    const { showId } = req.params;
    if (!/^\d+$/.test(showId)) throw new Error("showId must be numeric");

    const pdfLinks = await scrapeShowResultPdfs(showId);

    const results = [];
    for (const pdfLink of pdfLinks) {
      const text = await fetchPdfText(pdfLink.url);
      const placings = extractPlacingsFromPdfText(text);

      if (placings.length) {
        results.push({
          title: pdfLink.text,
          pdfUrl: pdfLink.url,
          placings,
        });
      }
    }

    res.json({
      showId,
      showUrl: `${BASE}/show.php?show=${showId}`,
      resultFilesFound: pdfLinks.length,
      resultFilesParsed: results.length,
      results,
      pointsRule:
        "Points are computed from placings using default 10/6/4/2/1/0.5 mapping (1st–6th). Adjust DEFAULT_POINTS in server.js per your rules.",
      legalNote:
        "This only targets publicly accessible pages/files and includes light caching. Respect the site’s terms and avoid heavy request rates.",
    });
  } catch (e) {
    res.status(400).json({ error: e.message || String(e) });
  }
});

const PORT = process.env.PORT || 8787;
app.listen(PORT, () => console.log(`Scraper API running on http://localhost:${PORT}`));
