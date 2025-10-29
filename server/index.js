// server/index.js
import express from "express";
import fetch from "node-fetch";
import dotenv from "dotenv";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import * as cheerio from "cheerio";
import fs from "fs";
import { execFile } from "child_process";
import { promisify } from "util";
import { parse as parseCsv } from "csv-parse/sync";

// __dirname + dotenv (always load server/.env)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, ".env") });

// child_process helper
const execFileAsync = promisify(execFile);

const app = express();
app.use(cors());

// Serve static front-end (index.html, etc.) from project root
const clientDir = path.join(__dirname, "..");
app.use(express.static(clientDir));

// Helpers
const toTM = (d) => new Date(d).toISOString().split(".")[0] + "Z";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slugify = (s) =>
  (s || "")
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");

// Cache (area ids + geocodes)
const CACHE_DIR = path.join(__dirname, ".cache");
const RA_CACHE_FILE = path.join(CACHE_DIR, "ra-cache.json");
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
let RA_CACHE = {};
try {
  RA_CACHE = JSON.parse(fs.readFileSync(RA_CACHE_FILE, "utf8"));
} catch {
  RA_CACHE = {};
}
const saveRaCache = () => {
  try {
    fs.writeFileSync(RA_CACHE_FILE, JSON.stringify(RA_CACHE, null, 2), "utf8");
  } catch {}
};

// ---------- Ticketmaster ----------
function categoryFromTM(classifications = []) {
  const includesAny = (txt, list) =>
    typeof txt === "string" && list.some((w) => txt.toLowerCase().includes(w));

  for (const c of classifications) {
    const seg = (c?.segment?.name || "").toLowerCase();
    const gen = (c?.genre?.name || "").toLowerCase();
    const sub = (c?.subGenre?.name || "").toLowerCase();

    if (
      includesAny(seg, ["sport"]) ||
      includesAny(gen, [
        "sport",
        "football",
        "soccer",
        "hockey",
        "basketball",
        "tennis",
        "golf",
        "handball",
        "volleyball",
        "boxing",
        "mma",
        "motorsport",
      ]) ||
      includesAny(sub, [
        "sport",
        "football",
        "soccer",
        "hockey",
        "basketball",
        "tennis",
        "golf",
        "handball",
        "volleyball",
        "boxing",
        "mma",
        "motorsport",
      ])
    )
      return "sports";

    if (
      includesAny(seg, ["music"]) ||
      includesAny(gen, [
        "music",
        "concert",
        "rock",
        "pop",
        "hip hop",
        "hip-hop",
        "electronic",
        "edm",
        "jazz",
        "blues",
        "classical",
      ]) ||
      includesAny(sub, [
        "rock",
        "pop",
        "hip hop",
        "hip-hop",
        "electronic",
        "edm",
        "jazz",
        "blues",
        "classical",
      ])
    )
      return "music";

    if (
      includesAny(seg, ["arts", "theatre", "theater"]) ||
      includesAny(gen, [
        "arts",
        "theatre",
        "theater",
        "classical",
        "comedy",
        "opera",
        "ballet",
        "musical",
        "circus",
        "culture",
        "classics",
      ]) ||
      includesAny(sub, [
        "theatre",
        "theater",
        "comedy",
        "opera",
        "ballet",
        "musical",
        "circus",
      ])
    )
      return "art";
  }
  return "other";
}

function normalizeTM(ev) {
  const title = ev?.name || "Untitled";
  const url = ev?.url || "#";
  const date = ev?.dates?.start?.dateTime || null;

  const venue = ev?._embedded?.venues?.[0] || ev?.venues?.[0] || {};
  const venueName =
    venue?.name ||
    venue?.address?.line1 ||
    venue?.address?.localizedAddressDisplay ||
    "Venue TBD";

  const latStr =
    venue?.location?.latitude ?? venue?.latitude ?? venue?.geo?.latitude ?? null;
  const lngStr =
    venue?.location?.longitude ?? venue?.longitude ?? venue?.geo?.longitude ?? null;

  const lat = latStr != null ? parseFloat(latStr) : null;
  const lng = lngStr != null ? parseFloat(lngStr) : null;

  const category = categoryFromTM(ev?.classifications || []);

  return { title, venue: venueName, date, category, lat, lng, url };
}

async function fetchTM({ city, startISO, endISO, lat, lng, radiusKm }) {
  const apiKey = process.env.TM_API_KEY;
  const t0 = Date.now();
  if (!apiKey) return [];

  const base = new URL("https://app.ticketmaster.com/discovery/v2/events.json");
  base.searchParams.set("apikey", apiKey);
  base.searchParams.set("sort", "date,asc");
  base.searchParams.set("startDateTime", startISO);
  base.searchParams.set("endDateTime", endISO);
  base.searchParams.set("size", "200");

  if (lat != null && lng != null) {
    base.searchParams.set("latlong", `${lat},${lng}`);
    base.searchParams.set("radius", String(radiusKm || 50));
  } else if (city) {
    base.searchParams.set("city", city);
  }

  const all = [];
  let page = 0;
  const MAX_PAGES = 20;

  while (page < MAX_PAGES) {
    const url = new URL(base.toString());
    url.searchParams.set("page", String(page));
    url.searchParams.set("include", "venues");

    const resp = await fetch(url.toString());
    if (!resp.ok) {
      const text = await resp.text();
      console.warn("[TM] Non-OK:", resp.status, text.slice(0, 200));
      break;
    }

    const data = await resp.json();
    const items = data?._embedded?.events || [];
    all.push(...items);

    const current = data?.page?.number ?? page;
    const totalPages = data?.page?.totalPages ?? page + 1;
    if (current >= totalPages - 1) break;
    page += 1;
  }

  console.log(
    `Fetched ${all.length} Ticketmaster events (raw) in ${Date.now() - t0} ms`
  );
  return all;
}

// ---------- RA Area ID via guide (cached) ----------
async function getRAAreaId(city) {
  const key = `areaId:${city.toLowerCase()}`;
  if (RA_CACHE[key]) {
    console.log(`[RA] Using cached area id for ${city}: ${RA_CACHE[key]}`);
    return RA_CACHE[key];
  }

  const slug = slugify(city);
  const candidates = [`https://ra.co/guide/de/${slug}`, `https://ra.co/guide/${slug}`];
  const UA =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36";

  for (const url of candidates) {
    try {
      const resp = await fetch(url, { headers: { "User-Agent": UA } });
      console.log(`[RA] Guide fetch ${resp.status} for ${url}`);
      if (!resp.ok) continue;
      const html = await resp.text();
      const $ = cheerio.load(html);
      const raw = $('script#__NEXT_DATA__').first().text();
      if (!raw) continue;
      const next = JSON.parse(raw);

      let found = null;
      (function walk(node) {
        if (found || !node) return;
        if (Array.isArray(node)) return node.forEach(walk);
        if (typeof node === "object") {
          const nm = (node.cityName || node.name || "").toString().toLowerCase();
          if (nm === city.toLowerCase() && (node.areaId || node.id)) {
            found = Number(node.areaId || node.id);
            return;
          }
          for (const k of Object.keys(node)) walk(node[k]);
        }
      })(next);

      if (found && Number.isFinite(found)) {
        RA_CACHE[key] = found;
        saveRaCache();
        console.log(`[RA] Found area id for ${city}: ${found}`);
        return found;
      }
    } catch (err) {
      console.log(`[RA] Guide parse failed on ${url}:`, err.message);
    }
  }

  console.warn(`[RA] Could not discover area id for ${city}.`);
  return null;
}

// Geocode via Nominatim (cached)
async function geocodeVenue(venueName, city) {
  if (!venueName) return null;
  const q = `${venueName}, ${city}, Germany`.toLowerCase();
  const geoKey = `geo:${q}`;
  if (RA_CACHE[geoKey]) return RA_CACHE[geoKey];

  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", `${venueName}, ${city}, Germany`);
  url.searchParams.set("format", "json");
  url.searchParams.set("limit", "1");
  url.searchParams.set("countrycodes", "de");

  // be polite
  await sleep(300);

  const headers = {
    "User-Agent": "LocalEventsMap/1.0 (GitHub: bulato/local-events-map)",
  };
  if (process.env.NOMINATIM_EMAIL) headers["Accept-Contact"] = process.env.NOMINATIM_EMAIL;

  const resp = await fetch(url.toString(), { headers });
  if (!resp.ok) return null;
  const arr = await resp.json();
  if (arr && arr[0]) {
    const result = { lat: parseFloat(arr[0].lat), lng: parseFloat(arr[0].lon) };
    RA_CACHE[geoKey] = result;
    saveRaCache();
    return result;
  }
  return null;
}

// ---------- RA via Python scraper ----------
async function fetchRA_viaPython(city = "Munich", days = 30) {
  const projRoot = path.join(__dirname, "..");
  const scraperDir = path.join(projRoot, "integrations", "ra-scraper");
  const scriptPath = path.join(scraperDir, "event_fetcher.py");

  // Prefer the venv python if it exists
  const venvPy = path.join(scraperDir, ".venv", "bin", "python3");
  const py = fs.existsSync(venvPy) ? venvPy : "python3";

  // Dates
  const now = new Date();
  const end = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const startStr = now.toISOString().slice(0, 10);
  const endStr = end.toISOString().slice(0, 10);

  // Munich area id
  const area = "151";

  // CSV path
  const csvPath = path.join(__dirname, ".cache", `ra-${city}.csv`);

  try {
    const { stderr } = await execFileAsync(
      py,
      [scriptPath, area, startStr, endStr, "-o", csvPath],
      { cwd: scraperDir, timeout: 180000 }
    );
    if (stderr) console.warn("[RA-Python stderr]", stderr);

    const csvText = fs.readFileSync(csvPath, "utf8");
    const rows = parseCsv(csvText, { columns: true, skip_empty_lines: true });

    const prelim = rows
      .map((r) => {
        const title = r["Event name"] || r["Name"] || r["Title"] || "Untitled";
        const venue = r["Venue"] || "Venue TBD";
        const dateStr = r["Date"] || r["Start Date"] || r["Datetime"] || null;
        const urlRaw = r["Event URL"] || r["URL"] || "";
        const url =
          urlRaw && urlRaw.startsWith("http")
            ? urlRaw
            : urlRaw
            ? `https://ra.co${urlRaw.startsWith("/") ? urlRaw : `/${urlRaw}`}`
            : "#";

        let date = null;
        if (dateStr) {
          const d = new Date(dateStr);
          if (!isNaN(d.getTime())) date = d.toISOString();
        }
        return {
          title,
          venue,
          date,
          url,
          category: "clubbing",
          lat: null,
          lng: null,
        };
      })
      .filter((e) => e.date);

    // Geocode (cap + throttle for speed on cold cache)
    const MAX_GEOCODES = Number(process.env.RA_GEOCODE_LIMIT || "40"); // a bit higher now
    const geocodeStart = Date.now();
    let cacheHits = 0, geocoded = 0;
    const out = [];

    const concurrency = 5; // run up to 5 geocodes at once
    let active = 0;
    let idx = 0;

    async function worker() {
    while (idx < prelim.length) {
        const i = idx++;
        const e = prelim[i];

        // Respect cap when we *need* a new geocode
        const needsGeo = e.lat == null && e.lng == null;
        if (needsGeo && geocoded >= MAX_GEOCODES) {
        // skip geocoding, keep as no-coords → won’t render
        continue;
        }

        // Try cache first
        const q = `${e.venue}, ${city}, Germany`.toLowerCase();
        const geoKey = `geo:${q}`;
        if (RA_CACHE[geoKey]) {
        const g = RA_CACHE[geoKey];
        out.push({ ...e, lat: g.lat, lng: g.lng });
        cacheHits += 1;
        continue;
        }

        // Fresh geocode
        const g = await geocodeVenue(e.venue, city);
        if (g) {
        out.push({ ...e, lat: g.lat, lng: g.lng });
        geocoded += 1;
        }
    }
    }

    const t0 = Date.now();
    active = concurrency;
    const workers = Array.from({ length: concurrency }, () => worker());
    await Promise.all(workers);

    const geoMs = Date.now() - geocodeStart;
    console.log(
    `[RA/Python] rows=${rows.length}, normalized=${prelim.length}, withCoords=${out.length}, cacheHits=${cacheHits}, geocoded=${geocoded}, geoMs=${geoMs}`
    );
    return out;
  } catch (err) {
    console.warn("[RA] Python scraper failed:", err.message);
    return [];
  } finally {
    try {
    fs.unlinkSync(csvPath);
    } catch (e) {
    // ignore cleanup errors
    }
  }
}

// -------- API route (merge TM + RA) --------
app.get("/api/events", async (req, res) => {
  try {
    const city = req.query.city || "Munich";
    const days = Number.parseInt(req.query.days || "21", 10);

    const lat = req.query.lat ? parseFloat(req.query.lat) : null;
    const lng = req.query.lng ? parseFloat(req.query.lng) : null;
    const radiusKm = req.query.radius ? parseInt(req.query.radius, 10) : 75;

    if (!process.env.TM_API_KEY) {
      return res.status(500).json({ error: "Missing TM_API_KEY in .env" });
    }

    const now = new Date();
    const startISO = toTM(now);
    const endISO = toTM(new Date(now.getTime() + days * 24 * 60 * 60 * 1000));

    const tAll = Date.now();
    const tTM = Date.now();
    const tmPromise = fetchTM({ city, startISO, endISO, lat, lng, radiusKm });

    const tRA = Date.now();
    const raPromise = fetchRA_viaPython(city, days);

    const [tmRaw, raMapped] = await Promise.all([tmPromise, raPromise]);
    const tmMs = Date.now() - tTM;
    const raMs = Date.now() - tRA;

    const tmNorm = tmRaw
      .map(normalizeTM)
      .filter((e) => e.lat && e.lng && e.date);
    const merged = [...tmNorm, ...(raMapped || [])];

    // De-dup
    const seen = new Set();
    const deduped = [];
    for (const e of merged) {
      const key = `${(e.title || "").toLowerCase()}|${(e.venue || "").toLowerCase()}|${(e.date || "").slice(0, 13)}`;
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(e);
      }
    }

    const catCounts = deduped.reduce((acc, e) => {
      const k = e.category || "other";
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});

    const totalMs = Date.now() - tAll;
    console.log(
      `TM(raw): ${tmRaw.length}, TM(mapped): ${tmNorm.length}; RA(mapped): ${raMapped?.length || 0} → merged: ${deduped.length}; ` +
        `catCounts: ${JSON.stringify(catCounts)}; timings: TM=${tmMs}ms RA=${raMs}ms total=${totalMs}ms`
    );

    res.json({
    city,
    days,
    windowStartISO: startISO,
    windowEndISO: endISO,
    count_tm_raw: tmRaw.length,
    count_tm_mapped: tmNorm.length,
    count_ra_mapped: raMapped?.length || 0,
    count_merged: deduped.length,
    timings: { tmMs, raMs, totalMs },
    catCounts,
    events: deduped,
    });
  } catch (err) {
    console.error("[/api/events] Aggregation failed:", err);
    return res.status(500).json({ error: "Aggregation failed" });
  }
});

// ---- Start server
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`✅ Server running at http://localhost:${PORT}`);
  console.log("Serving front-end from:", clientDir);
});