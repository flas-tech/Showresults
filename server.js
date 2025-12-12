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

// --------------------
// Job + SSE log system
// --------------------
const jobs = new Map(); // jobId -> { status, logs[], result?, clients:Set(res) }

function newJob() {
  const jobId = cryptoRandomId();
  jobs.set(jobId, { status: "queued", logs: [], result: null, clients: new Set() });
  return jobId;
}

function log(jobId, msg) {
  const job = jobs.get(jobId);
  if (!job) return;
  const line = `[${new Date().toISOString()}] ${msg}`;
  job.logs.push(line);

  // Push to SSE clients
  for (const res of job.clients) {
    res.write(`event: log\ndata: ${jsonEscape(line)}\n\n`);
  }
}

function setStatus(jobId, status) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.status = status;
  for (const res of job.clients) {
    res.write(`event: status\ndata: ${jsonEscape(status)}\n\n`);
  }
}

function setResult(jobId, result) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.result = result;
  setStatus(jobId, "done");
  for (const res of job.clients) {
    res.write(`event: done\ndata: ${jsonEscape("done")}\n\n`);
  }
}

function failJob(jobId, errMsg) {
  const job = jobs.get(jobId);
  if (!job) return;
  job.result = { error: errMsg };
  setStatus(jobId, "error");
  log(jobId, `ERROR: ${errMsg}`);
  for (const res of job.clients) {
    res.write(`event: done\ndata: ${jsonEscape("error")}\n\n`);
  }
}

function jsonEscape(v) {
  // Ensure SSE data is a single JSON string
  return JSON.stringify(String(v));
}

function cryptoRandomId() {
  // Node >=16: use built-in crypto for random bytes
  // Keep it small and URL-safe
  const { randomBytes } = await import("crypto");
  return randomBytes(10).toString("hex");
}

// --------------------
// Small in-memory cache
// --------------------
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

async function fetchHtml(url, jobId) {
  const cached = cacheGet(url);
  if (cached) {
    log(jobId, `Cache hit: HTML ${url}`);
    return cached;
  }

  log(jobId, `Fetching HTML: ${url}`);
  const resp = await axios.get(url, {
    timeout: 25000,
    headers: { "User-Agent": "BarnPilotScraper/1.0 (contact: you@example.com)" },
    validateStatus: (s) => s >= 200 && s < 400,
  });

  cacheSet(url, resp.data);
  log(jobId, `Fetched HTML (${resp.status}): ${url}`);
  return resp.data;
}

async function fetchPdfText(url, jobId) {
  const cached = cacheGet(url);
  if (cached) {
    log(jobId, `Cache hit: PDF text ${url}`);
    return cached;
  }

  log(jobId, `Downloading PDF: ${url}`);
  const resp = await axios.get(url, {
    timeout: 30000,
    responseType: "arraybuffer",
    headers: { "User-Agent": "BarnPilotScraper/1.0 (contact: you@example.com)" },
    validateStatus: (s) => s >= 200 && s < 400,
  });

  log(jobId, `Parsing PDF text...`);
  const data = await pdf(Buffer.from(resp.data));
  const text = data.text || "";
  cacheSet(url, text);

  log(jobId, `Parsed PDF text (${text.length.toLocaleString()} chars)`);
  return text;
}

// --------------------
// Parsing helpers
// --------------------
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

function parsePlacingLine(line) {
  const tokens = normalizeSpace(line).split(" ");
  if (tokens.length < 10) return null;

  const place = tokens[0];
  const entry = tokens[1];

  if (!/^\d+(st|nd|rd|th)$/.test(place)) return null;
  if (!/^\d+$/.test(entry)) return null;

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
  i--; // riderId

  const riderName = normalizeSpace(riderNameTokens.join(" "));
  if (!riderName) return null;

  const ownerNameTokens = [];
  while (i >= 0 && !isNumericToken(tokens[i])) {
    ownerNameTokens.unshift(tokens[i]);
    i--;
  }
  if (i < 0) return null;
  i--; // ownerId

  const ownerName = normalizeSpace(ownerNameTokens.join(" "));
  if (!ownerName) return null;

  const horseTokens = tokens.slice(2, i + 1);
  const horseName = normalizeSpace(horseTokens.join(" "));
  if (!horseName) return null;

  return { place, entry, horseName, ownerName, riderName, score: Number(score), money: Number(money) };
}

function computePoints(place, pointsMap = DEFAULT_POINTS) {
  return pointsMap[place] ?? 0;
}

function extractPlacingsFromPdfText(pdfText, jobId) {
  const lines = String(pdfText)
    .split("\n")
    .map((l) => normalizeSpace(l))
    .filter(Boolean);

  let candidateLines = 0;
  const placings = [];

  for (const line of lines) {
    if (!/^\d+(st|nd|rd|th)\s+\d+\s+/.test(line)) continue;
    candidateLines++;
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

  log(jobId, `Candidate placing lines: ${candidateLines}, parsed rows: ${placings.length}`);
  return placings;
}

async function scrapeShowResultPdfs(showId, jobId) {
  const showUrl = `${BASE}/show.php?show=${showId}`;
  const html = await fetchHtml(showUrl, jobId);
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

  log(jobId, `Total links found on show page: ${links.length}`);

  const pdfs = links.filter(
    (l) =>
      /\.pdf(\?|$)/i.test(l.url) &&
      /(results|class results|placings|placing|composite|usef)/i.test(l.text)
  );

  const seen = new Set();
  const deduped = pdfs.filter((p) => (seen.has(p.url) ? false : (seen.add(p.url), true)));

  log(jobId, `Result-like PDFs found: ${deduped.length}`);
  return deduped;
}

// --------------------
// API
// --------------------

// Create job: POST { showId }
app.post("/api/jobs", async (req, res) => {
  try {
    const showId = String(req.body?.showId ?? "").trim();
    if (!/^\d+$/.test(showId)) {
      res.status(400).json({ error: "showId must be numeric" });
      return;
    }

    const jobId = await (async () => {
      // create jobId with crypto
      const { randomBytes } = await import("crypto");
      const id = randomBytes(10).toString("hex");
      jobs.set(id, { status: "queued", logs: [], result: null, clients: new Set() });
      return id;
    })();

    res.json({ jobId });

    // Run async (but in-process)
    (async () => {
      try {
        setStatus(jobId, "running");
        log(jobId, `Job started for showId=${showId}`);

        const pdfLinks = await scrapeShowResultPdfs(showId, jobId);

        const results = [];
        for (let idx = 0; idx < pdfLinks.length; idx++) {
          const pdfLink = pdfLinks[idx];
          log(jobId, `Processing PDF ${idx + 1}/${pdfLinks.length}: ${pdfLink.text || pdfLink.url}`);

          const text = await fetchPdfText(pdfLink.url, jobId);
          const placings = extractPlacingsFromPdfText(text, jobId);

          if (placings.length) {
            results.push({ title: pdfLink.text, pdfUrl: pdfLink.url, placings });
            log(jobId, `✅ Parsed ${placings.length} rows from this PDF`);
          } else {
            log(jobId, `⚠️ No rows parsed from this PDF (format may differ)`);
          }
        }

        setResult(jobId, {
          showId,
          showUrl: `${BASE}/show.php?show=${showId}`,
          resultFilesFound: pdfLinks.length,
          resultFilesParsed: results.length,
          results,
          pointsRule:
            "Points are computed from placings using default 10/6/4/2/1/0.5 mapping (1st–6th). Adjust DEFAULT_POINTS in server.js per your rules.",
        });

        log(jobId, `Job complete.`);
      } catch (err) {
        failJob(jobId, err?.message || String(err));
      }
    })();
  } catch (err) {
    res.status(500).json({ error: err?.message || String(err) });
  }
});

// SSE stream: GET /api/jobs/:jobId/events
app.get("/api/jobs/:jobId/events", (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);
  if (!job) {
    res.status(404).end();
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  // Register
  job.clients.add(res);

  // Send existing logs immediately
  res.write(`event: status\ndata: ${jsonEscape(job.status)}\n\n`);
  for (const line of job.logs) {
    res.write(`event: log\ndata: ${jsonEscape(line)}\n\n`);
  }

  // Clean up on close
  req.on("close", () => {
    job.clients.delete(res);
  });
});

// Result: GET /api/jobs/:jobId
app.get("/api/jobs/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: "job not found" });
    return;
  }
  res.json({ jobId: req.params.jobId, status: job.status, result: job.result });
});

const PORT = process.env.PORT || 8787;
app.listen(PORT, () => console.log(`Scraper API running on http://localhost:${PORT}`));
