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

// ---- Feature flags ----
const RA_ENABLED = true;    // enable Resident Advisor (Python fetcher)
const EB_ENABLED = false;   // hard-disable Eventbrite for now

// ---- RA scrape lock to avoid concurrent Python runs ----
const RA_LOCKS = new Map();
function raLockKey(city, days){ return `${city}__${days}`; }
async function fetchRA_withLock(city, days, fn){
  const key = raLockKey(city, days);
  if (RA_LOCKS.has(key)) return RA_LOCKS.get(key);
  const p = fn(city, days).finally(()=> RA_LOCKS.delete(key));
  RA_LOCKS.set(key, p);
  return p;
}

// ---- App versioning ----
const APP_VERSION = "0.5.1";
const BUILD_TIME = new Date().toISOString();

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

// Lightweight version endpoint for frontend + health checks
app.get("/version", (_req, res) => {
  res.json({ version: APP_VERSION, buildTime: BUILD_TIME });
});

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
console.log(`[server] Providers → RA=${RA_ENABLED ? "on" : "off"}, EB=${EB_ENABLED ? "on" : "off"}; Ticketmaster always on`);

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
// ---- Simple in-memory response cache (per city+days) ----
const MEMORY_CACHE = new Map();
/**
 * Get cached payload if fresh within TTL.
 * @param {string} key
 * @param {number} ttlMs
 */
function getFromCache(key, ttlMs = Number(process.env.CACHE_TTL_MS || 120000)) {
  const hit = MEMORY_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.t > ttlMs) {
    MEMORY_CACHE.delete(key);
    return null;
  }
  return hit.data;
}
function putInCache(key, data) {
  MEMORY_CACHE.set(key, { t: Date.now(), data });
}
function makeCacheKey({ city, days, lat, lng, radiusKm }) {
  return JSON.stringify({ city, days, lat: lat ?? null, lng: lng ?? null, r: radiusKm ?? null, v: APP_VERSION });
}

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
// async function fetchRA_viaPython(city = "Munich", days = 30) {
//   const projRoot = path.join(__dirname, "..");
//   const scraperDir = path.join(projRoot, "integrations", "ra-scraper");
//   const scriptPath = path.join(scraperDir, "our_event_fetcher.py");

//   // Prefer the venv python if it exists
//   const venvPy = path.join(scraperDir, ".venv", "bin", "python3");
//   const py = fs.existsSync(venvPy) ? venvPy : "python3";
//   if (py !== "python3") console.log("[RA] Using venv python:", py);

//   // Dates
//   const now = new Date();
//   const end = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
//   const startStr = now.toISOString().slice(0, 10);
//   const endStr = end.toISOString().slice(0, 10);

//   // Munich area id
//   const area = "151";

//   // CSV path
//   const csvPath = path.join(__dirname, ".cache", `ra-${city}.csv`);
//   fs.mkdirSync(path.dirname(csvPath), { recursive: true });
//   try {
//     const { stderr } = await execFileAsync(
//       py,
//       [scriptPath, area, startStr, endStr, "-o", csvPath],
//       { cwd: scraperDir, timeout: 180000 }
//     );
//     if (stderr) console.warn("[RA-Python stderr]", stderr);

//     // If the scraper didn’t create a file, bail out cleanly
//     if (!fs.existsSync(csvPath)) {
//       console.warn("[RA] CSV not created by scraper (0 rows).");
//       return [];
//     }

//    // Guard again in case another process removed the file between existsSync and read
//     if (!fs.existsSync(csvPath)) {
//     console.warn("[RA] CSV disappeared before read (race). Returning [].");
//     return [];
//     }
//     const csvText = fs.readFileSync(csvPath, "utf8");
//     if (!csvText || csvText.trim().length === 0) {
//     console.warn("[RA] CSV exists but is empty.");
//     return [];
//     }

//     const rows = parseCsv(csvText, { columns: true, skip_empty_lines: true });
//     if (!Array.isArray(rows) || rows.length === 0) {
//       console.warn("[RA] Parsed CSV is empty.");
//       return [];
//     }
    
//     const prelim = rows
//       .map((r) => {
//         const title = r["Event name"] || r["Name"] || r["Title"] || "Untitled";
//         const venue = r["Venue"] || "Venue TBD";
//         const dateStr = r["Date"] || r["Start Date"] || r["Datetime"] || null;
//         const urlRaw = r["Event URL"] || r["URL"] || "";
//         const url =
//           urlRaw && urlRaw.startsWith("http")
//             ? urlRaw
//             : urlRaw
//             ? `https://ra.co${urlRaw.startsWith("/") ? urlRaw : `/${urlRaw}`}`
//             : "#";

//         let date = null;
//         if (dateStr) {
//           const d = new Date(dateStr);
//           if (!isNaN(d.getTime())) date = d.toISOString();
//         }
//         return {
//           title,
//           venue,
//           date,
//           url,
//           category: "clubbing",
//           lat: null,
//           lng: null,
//         };
//       })
//       .filter((e) => e.date);

//     // Geocode (cap + throttle for speed on cold cache)
//     const MAX_GEOCODES = Number(process.env.RA_GEOCODE_LIMIT || "40"); // a bit higher now
//     const geocodeStart = Date.now();
//     let cacheHits = 0, geocoded = 0;
//     const out = [];

//     const concurrency = 5; // run up to 5 geocodes at once
//     let active = 0;
//     let idx = 0;

//     async function worker() {
//       while (idx < prelim.length) {
//         const i = idx++;
//         const e = prelim[i];

//         // Respect cap when we *need* a new geocode
//         const needsGeo = e.lat == null && e.lng == null;
//         if (needsGeo && geocoded >= MAX_GEOCODES) {
//           // skip geocoding, keep as no-coords → won’t render
//           continue;
//         }

//         // Try cache first
//         const q = `${e.venue}, ${city}, Germany`.toLowerCase();
//         const geoKey = `geo:${q}`;
//         if (RA_CACHE[geoKey]) {
//           const g = RA_CACHE[geoKey];
//           out.push({ ...e, lat: g.lat, lng: g.lng });
//           cacheHits += 1;
//           continue;
//         }

//         // Fresh geocode
//         const g = await geocodeVenue(e.venue, city);
//         if (g) {
//           out.push({ ...e, lat: g.lat, lng: g.lng });
//           geocoded += 1;
//         }
//       }
//     }

//     const t0 = Date.now();
//     active = concurrency;
//     const workers = Array.from({ length: concurrency }, () => worker());
//     await Promise.all(workers);

//     const geoMs = Date.now() - geocodeStart;
//     console.log(
//       `[RA/Python] rows=${rows.length}, normalized=${prelim.length}, withCoords=${out.length}, cacheHits=${cacheHits}, geocoded=${geocoded}, geoMs=${geoMs}`
//     );
//     return out;
//   } catch (err) {
//     console.warn("[RA] Python scraper failed:", err.message);
//     return [];
//   } finally {
//     // keep CSV for fallback/diagnostics; do not unlink to avoid ENOENT races
//   }
// }

// ---------- RA via Python scraper (enabled) ----------
async function fetchRA_viaPython(city = "Munich", days = 30) {
  // Prefer the GitHub scraper (event_fetcher.py). If missing or failing, retry once after installing deps,
  // then fall back to our_event_fetcher.py. Finally, return [] if still no rows.
  const projRoot = path.join(__dirname, "..");
  const scraperDir = path.join(projRoot, "integrations", "ra-scraper");

  const githubScript = path.join(scraperDir, "event_fetcher.py");          // from djb-gt/resident-advisor-events-scraper
  const ourScript    = path.join(scraperDir, "our_event_fetcher.py");       // local fallback

  // Prefer the venv python
  const venvPy = path.join(scraperDir, ".venv", "bin", "python3");
  const py = fs.existsSync(venvPy) ? venvPy : "python3";
  if (py !== "python3") console.log("[RA] Using venv python:", py);

  // Compute date window
  const now = new Date();
  const end = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  const startStr = now.toISOString().slice(0, 10);
  const endStr = end.toISOString().slice(0, 10);

  // Resolve RA area id; fall back to Munich=151 if unknown
  let areaId = await getRAAreaId(city);
  if (!Number.isFinite(areaId)) areaId = 151;

  // Ensure cache folder and CSV path
  const csvPath = path.join(__dirname, ".cache", `ra-${city}.csv`);
  fs.mkdirSync(path.dirname(csvPath), { recursive: true });

  // Helper to parse a CSV file into normalized events
  function parseRAcsvOrEmpty(cPath) {
    if (!fs.existsSync(cPath)) return [];
    let csvText = "";
    try { csvText = fs.readFileSync(cPath, "utf8"); } catch { return []; }
    if (!csvText.trim()) return [];
    let rows = [];
    try {
      rows = parseCsv(csvText, { columns: true, skip_empty_lines: true });
    } catch (e) {
      console.warn("[RA] CSV parse failed:", e.message);
      return [];
    }
    const prelim = rows.map((r) => {
      const title = r["Event name"] || r["Name"] || r["Title"] || "Untitled";
      const venue = r["Venue"] || "Venue TBD";
      const dateStr = r["Date"] || r["Start Date"] || r["Datetime"] || null;
      const urlRaw = r["Event URL"] || r["URL"] || "";
      const url = urlRaw && urlRaw.startsWith("http")
        ? urlRaw
        : (urlRaw ? `https://ra.co${urlRaw.startsWith("/") ? urlRaw : `/${urlRaw}`}` : "#");

      let date = null;
      if (dateStr) {
        const d = new Date(dateStr);
        if (!isNaN(d.getTime())) date = d.toISOString();
      }
      return { title, venue, date, url, category: "clubbing", lat: null, lng: null };
    }).filter((e) => e.date);

    return prelim;
  }

  async function geocodeList(cityName, prelim) {
    const MAX_GEOCODES = Number(process.env.RA_GEOCODE_LIMIT || "40");
    let cacheHits = 0, geocoded = 0;
    const out = [];
    let idx = 0;
    const concurrency = 5;
    async function worker() {
      while (idx < prelim.length) {
        const i = idx++;
        const e = prelim[i];

        const needsGeo = (e.lat == null && e.lng == null);
        if (needsGeo && geocoded >= MAX_GEOCODES) continue;

        const q = `${e.venue}, ${cityName}, Germany`.toLowerCase();
        const geoKey = `geo:${q}`;
        if (RA_CACHE[geoKey]) {
          const g = RA_CACHE[geoKey];
          out.push({ ...e, lat: g.lat, lng: g.lng });
          cacheHits += 1;
          continue;
        }
        const g = await geocodeVenue(e.venue, cityName);
        if (g) {
          out.push({ ...e, lat: g.lat, lng: g.lng });
          geocoded += 1;
        }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    console.log(`[RA] geocoded=${geocoded} cacheHits=${cacheHits}`);
    return out;
  }

  // Try runner with auto-install on ModuleNotFoundError (bs4/lxml/html5lib commonly needed)
  async function runPython(scriptPath, label) {
    try {
      const { stdout, stderr } = await execFileAsync(
        py,
        [scriptPath, String(areaId), startStr, endStr, "-o", csvPath],
        { cwd: scraperDir, timeout: 180000 }
      );
      if (stderr) console.warn(`[RA/${label} stderr]`, stderr.trim());
      if (stdout) console.log(`[RA/${label} out]`, stdout.toString().trim());
      return true;
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      console.warn(`[RA/${label}] first attempt failed:`, msg);

      // If it's a ModuleNotFoundError, try installing missing bits and retry once.
      if (/ModuleNotFoundError: No module named/.test(msg) || /No module named/.test(msg)) {
        try {
          console.log("[RA] attempting dependency install (bs4 lxml html5lib) …");
          await execFileAsync(py, ["-m", "pip", "install", "-q", "beautifulsoup4", "lxml", "html5lib", "requests"], { cwd: scraperDir, timeout: 180000 });
          const { stdout, stderr } = await execFileAsync(
            py,
            [scriptPath, String(areaId), startStr, endStr, "-o", csvPath],
            { cwd: scraperDir, timeout: 180000 }
          );
          if (stderr) console.warn(`[RA/${label} stderr#2]`, stderr.trim());
          if (stdout) console.log(`[RA/${label} out#2]`, stdout.toString().trim());
          return true;
        } catch (err2) {
          console.warn(`[RA/${label}] retry after install failed:`, err2.message || String(err2));
          return false;
        }
      }
      return false;
    }
  }

  // 1) Prefer GitHub script if present
  if (fs.existsSync(githubScript)) {
    console.log("[RA] Using GitHub scraper: event_fetcher.py");
    const ok = await runPython(githubScript, "GitHub");
    let prelim = ok ? parseRAcsvOrEmpty(csvPath) : [];
    if (prelim.length > 0) {
      const out = await geocodeList(city, prelim);
      console.log(`[RA/GitHub] rows=${prelim.length}, withCoords=${out.length}`);
      return out;
    } else {
      console.warn("[RA/GitHub] CSV empty; will try local fallback our_event_fetcher.py");
    }
  } else {
    console.warn("[RA] GitHub scraper not found, falling back to local.");
  }

  // 2) Fallback to our local script
  if (fs.existsSync(ourScript)) {
    console.log("[RA] Using local scraper: our_event_fetcher.py");
    const ok = await runPython(ourScript, "Local");
    let prelim = ok ? parseRAcsvOrEmpty(csvPath) : [];
    if (prelim.length > 0) {
      const out = await geocodeList(city, prelim);
      console.log(`[RA/Local] rows=${prelim.length}, withCoords=${out.length}`);
      return out;
    } else {
      console.warn("[RA/Local] CSV empty after local script.");
    }
  } else {
    console.warn("[RA] Local scraper not found:", ourScript);
  }

  return [];
}

// ---------- RA HTML fallback (guide page) ----------
// async function fetchRA_fromGuide(city = "Munich", days = 30){
//   try {
//     const slug = slugify(city);
//     const candidates = [
//       `https://ra.co/guide/de/${slug}`,
//       `https://ra.co/guide/${slug}`
//     ];
//     const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36";
//     let html = "";
//     for (const url of candidates){
//       const resp = await fetch(url, { headers: { "User-Agent": UA } });
//       if (resp.ok){ html = await resp.text(); break; }
//     }
//     if (!html) return [];
//     const $ = cheerio.load(html);
//     // extract events from generic anchors
//     const out = [];
//     $('a[href^="/events/"]').each((_, el) => {
//       const href = $(el).attr('href') || "";
//       if (!/^\/events\/\d+/.test(href)) return;
//       const $a = $(el);
//       const parent = $a.closest("article, li, div");
//       const title = ($a.text() || parent.find("h3,h2").first().text() || "").trim();
//       if (!title) return;
//       // venue guess
//       const vA = parent.find('a[href^="/clubs/"], a[href^="/venues/"]').first();
//       const venue = (vA.text() || parent.find(".Text__Small,.Text__Muted").first().text() || "").trim() || "Venue TBD";
//       const venueHref = vA.attr("href") || null;
//       // date from <time>, else skip date filter (will be geofiltered by window outside)
//       let date = null;
//       const timeEl = parent.find("time[datetime]").first();
//       const dtAttr = timeEl.attr("datetime");
//       if (dtAttr){
//         const d = new Date(dtAttr);
//         if (!Number.isNaN(d.getTime())) date = d.toISOString();
//       }
//       out.push({
//         title, venue, date,
//         url: `https://ra.co${href}`,
//         venueUrl: venueHref ? `https://ra.co${venueHref}` : null,
//         category: "clubbing",
//         lat: null, lng: null
//       });
//     });
//     // date window filter
//     const now = Date.now();
//     const max = now + days*24*60*60*1000;
//     const within = out.filter(e => !e.date || (new Date(e.date).getTime() >= now && new Date(e.date).getTime() <= max));
//     // geocode minimal (cached)
//     const geocoded = [];
//     for (const e of within){
//       const q = `${e.venue}, ${city}, Germany`.toLowerCase();
//       const geoKey = `geo:${q}`;
//       if (RA_CACHE[geoKey]){
//         const g = RA_CACHE[geoKey];
//         geocoded.push({ ...e, lat: g.lat, lng: g.lng });
//         continue;
//       }
//       const g = await geocodeVenue(e.venue, city);
//       if (g) geocoded.push({ ...e, lat: g.lat, lng: g.lng });
//     }
//     console.log(`[RA/HTML] parsed=${out.length}, withCoords=${geocoded.length}`);
//     return geocoded;
//   } catch (e){
//     console.warn("[RA/HTML] failed:", e.message);
//     return [];
//   }
// }
// ---------- RA HTML fallback (guide page) ----------
async function fetchRA_fromGuide(city = "Munich", days = 30){
  try {
    const slug = slugify(city);
    const candidates = [
      `https://ra.co/guide/de/${slug}`,
      `https://ra.co/guide/${slug}`
    ];
    const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36";
    let html = "";
    for (const url of candidates){
      const resp = await fetch(url, { headers: { "User-Agent": UA } });
      if (resp.ok){ html = await resp.text(); break; }
    }
    if (!html) return [];
    const $ = cheerio.load(html);
    const out = [];
    $('a[href^="/events/"]').each((_, el) => {
      const href = $(el).attr('href') || "";
      if (!/^\/events\/\d+/.test(href)) return;
      const $a = $(el);
      const parent = $a.closest("article, li, div");
      const title = ($a.text() || parent.find("h3,h2").first().text() || "").trim();
      if (!title) return;
      const vA = parent.find('a[href^="/clubs/"], a[href^="/venues/"]').first();
      const venue = (vA.text() || parent.find(".Text__Small,.Text__Muted").first().text() || "").trim() || "Venue TBD";
      let date = null;
      const timeEl = parent.find("time[datetime]").first();
      const dtAttr = timeEl.attr("datetime");
      if (dtAttr){
        const d = new Date(dtAttr);
        if (!Number.isNaN(d.getTime())) date = d.toISOString();
      }
      out.push({
        title,
        venue,
        date,
        url: `https://ra.co${href}`,
        category: "clubbing",
        lat: null, lng: null
      });
    });
    const now = Date.now();
    const max = now + days*24*60*60*1000;
    const within = out.filter(e => !e.date || (new Date(e.date).getTime() >= now && new Date(e.date).getTime() <= max));
    const geocoded = [];
    for (const e of within){
      const q = `${e.venue}, ${city}, Germany`.toLowerCase();
      const geoKey = `geo:${q}`;
      if (RA_CACHE[geoKey]){
        const g = RA_CACHE[geoKey];
        geocoded.push({ ...e, lat: g.lat, lng: g.lng });
        continue;
      }
      const g = await geocodeVenue(e.venue, city);
      if (g) geocoded.push({ ...e, lat: g.lat, lng: g.lng });
    }
    console.log(`[RA/HTML] parsed=${out.length}, withCoords=${geocoded.length}`);
    return geocoded;
  } catch (e){
    console.warn("[RA/HTML] failed:", e.message);
    return [];
  }
}

// -------- API route (merge TM + RA + EB) --------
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

    // Try cache first for perceived snappiness
    const cacheKey = makeCacheKey({ city, days, lat, lng, radiusKm });
    const cached = getFromCache(cacheKey);
    if (cached) {
      console.log(`[CACHE] hit for ${cacheKey}`);
      return res.json(cached);
    }

    const tAll = Date.now();

    const tTM = Date.now();
    const tmPromise = fetchTM({ city, startISO, endISO, lat, lng, radiusKm });
    const tRA = Date.now();

    const raPromise = RA_ENABLED ? fetchRA_viaPython(city, days) : Promise.resolve([]);
    const ebPromise = EB_ENABLED ? fetchEventbrite({ city, startISO, endISO, lat, lng, radiusKm }) : Promise.resolve([]);

    const [tmRaw, raMapped, ebMapped] = await Promise.all([tmPromise, raPromise, ebPromise]);
    const tmMs = Date.now() - tTM;

    const tmNorm = tmRaw.map(normalizeTM).filter((e) => e.lat && e.lng && e.date);
    const merged = [
      ...tmNorm,
      ...(Array.isArray(raMapped) ? raMapped : []),
      ...(Array.isArray(ebMapped) ? ebMapped : []),
    ];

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
      `TM(raw): ${tmRaw.length}, TM(mapped): ${tmNorm.length}; ` +
      `RA(mapped): ${Array.isArray(raMapped) ? raMapped.length : 0}; ` +
      `EB(mapped): ${Array.isArray(ebMapped) ? ebMapped.length : 0} → merged: ${merged.length}; ` +
      `catCounts: ${JSON.stringify(catCounts)}; timings: TM=${tmMs}ms`
      + (RA_ENABLED ? ` RA=${Date.now() - tRA}ms` : ``)
      + ` total=${totalMs}ms`
    );

    const payload = {
      city,
      days,
      windowStartISO: startISO,
      windowEndISO: endISO,
      count_tm_raw: tmRaw.length,
      count_tm_mapped: tmNorm.length,
      count_ra_mapped: Array.isArray(raMapped) ? raMapped.length : 0,
      count_eb_mapped: Array.isArray(ebMapped) ? ebMapped.length : 0,
      count_merged: deduped.length,
      timings: { tmMs, totalMs },
      catCounts,
      events: deduped,
      appVersion: APP_VERSION,
    };
    putInCache(cacheKey, payload);
    return res.json(payload);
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
  console.log(`Version: ${APP_VERSION} (built ${BUILD_TIME})`);
});
// ---------- Eventbrite (optional) ----------
function normalizeEB(ev) {
  const title = ev?.name?.text || ev?.name || "Untitled";
  const url = ev?.url || (ev?.resource_uri ? ev.resource_uri : "#");
  const date = ev?.start?.utc || ev?.start?.local || null;

  const v = ev?.venue || {};
  const venueName = v?.name || v?.address?.localized_address_display || "Venue TBD";
  const lat = v?.latitude != null ? parseFloat(v.latitude) : null;
  const lng = v?.longitude != null ? parseFloat(v.longitude) : null;

  // Category mapping by Eventbrite category_id
  let category = "other";
  const cid = String(ev?.category_id || "");
  if (cid === "103") category = "music";
  else if (cid === "105") category = "art";
  else if (cid === "108") category = "sports";
  else if (cid === "102") category = "tech";

  // Fallback: try to infer tech by title keywords if no category present
  if (category === "other") {
    const t = (title || "").toLowerCase();
    if (/(tech|developer|devops|ai|it|startup|coding|programming|software|javascript|python|data|cloud|aws|gcp|azure|web3|blockchain)/.test(t)) {
      category = "tech";
    }
  }

  return { title, venue: venueName, date, category, lat, lng, url };
}

async function fetchEventbrite({ city, startISO, endISO, lat, lng, radiusKm }) {
  const token = process.env.EB_API_TOKEN;
  if (!token) {
    return [];
  }

  // Build base URL
  const base = new URL("https://www.eventbriteapi.com/v3/events/search/");
  base.searchParams.set("expand", "venue");
  base.searchParams.set("sort_by", "date");
  base.searchParams.set("start_date.range_start", startISO);
  base.searchParams.set("start_date.range_end", endISO);
  base.searchParams.set("page_size", "50");
  // Prefer lat/lng; else use city
  if (lat != null && lng != null) {
    base.searchParams.set("location.within", `${radiusKm || 50}km`);
    base.searchParams.set("location.latitude", String(lat));
    base.searchParams.set("location.longitude", String(lng));
  } else if (city) {
    base.searchParams.set("location.address", city);
    base.searchParams.set("location.within", `${radiusKm || 50}km`);
  }

  const headers = { Authorization: `Bearer ${token}` };
  const all = [];
  let page = 1;
  const MAX_PAGES = 10;

  while (page <= MAX_PAGES) {
    const url = new URL(base.toString());
    url.searchParams.set("page", String(page));
    const t0 = Date.now();
    const resp = await fetch(url.toString(), { headers });
    if (!resp.ok) {
      // EB public path often 404s without the right token/scope; fail quietly
      // to avoid slowing the pipeline.
      return [];
    }
    const data = await resp.json();
    const items = data?.events || [];
    all.push(...items);
    if (!data?.pagination?.has_more_items) break;
    page += 1;
  }

  // Map + keep only those that have coords & date
  const mapped = all.map(normalizeEB).filter(e => e.date && e.lat && e.lng);
  console.log(`[EB] raw=${all.length}, mapped=${mapped.length}`);
  return mapped;
}