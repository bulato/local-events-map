// server/index.js
import express from "express";
import fetch from "node-fetch";
import dotenv from "dotenv";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";

dotenv.config();

const app = express();
app.use(cors());

// Format to YYYY-MM-DDTHH:mm:ssZ (no milliseconds)
const toTM = d => new Date(d).toISOString().split('.')[0] + 'Z';

// Serve the front-end (index.html, events.json) from the parent folder
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const clientDir = path.join(__dirname, "..");
app.use(express.static(clientDir));

/** Normalize Ticketmaster event → your frontend shape */
function normalizeTM(ev) {
  const title = ev.name || "Untitled";
  const url = ev.url || "#";
  const date = ev?.dates?.start?.dateTime || null;

  const venue = ev?._embedded?.venues?.[0];
  const venueName = venue?.name || "Venue TBD";
  const lat = venue?.location?.latitude
    ? parseFloat(venue.location.latitude)
    : null;
  const lng = venue?.location?.longitude
    ? parseFloat(venue.location.longitude)
    : null;

  // Category mapping
  const seg = (ev?.classifications?.[0]?.segment?.name || "").toLowerCase();
  const gen = (ev?.classifications?.[0]?.genre?.name || "").toLowerCase();
  let category = "other";
  if (seg.includes("music")) category = "music";
  else if (seg.includes("arts") || gen.includes("fine art")) category = "art";
  else if (gen.includes("technology") || seg.includes("miscellaneous"))
    category = "tech";

  return { title, venue: venueName, date, category, lat, lng, url };
}

/** GET /api/events?city=Munich&days=7
 *  Returns normalized events for the given city and time window.
 */
app.get("/api/events", async (req, res) => {
  const city = req.query.city || "Munich";
  const days = Number.parseInt(req.query.days || "7", 10);

  const apiKey = process.env.TM_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "Missing TM_API_KEY in .env" });
  }

// Time window (UTC, no milliseconds)
    const toTM = (d) => new Date(d).toISOString().split('.')[0] + 'Z';
    const now = new Date();
    const startISO = toTM(now);
    const end = toTM(new Date(now.getTime() + days * 24 * 60 * 60 * 1000));

  try {
    const url = new URL("https://app.ticketmaster.com/discovery/v2/events.json");
    url.searchParams.set("apikey", apiKey);
    url.searchParams.set("city", city);
    url.searchParams.set("countryCode", "DE");
    url.searchParams.set("size", "100");
    url.searchParams.set("sort", "date,asc");
    url.searchParams.set("startDateTime", startISO);
    url.searchParams.set("endDateTime", end);

    const resp = await fetch(url.toString());
    if (!resp.ok) {
      const text = await resp.text();
      return res.status(resp.status).send(text);
    }

    const data = await resp.json();
    const items = data?._embedded?.events || [];

    const normalized = items
      .map(normalizeTM)
      .filter((e) => e.lat && e.lng && e.date);

    res.json({ city, days, count: normalized.length, events: normalized });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Ticketmaster fetch failed" });
  }
});

// Start server
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`✅ Server running at http://localhost:${PORT}`);
  console.log("Serving front-end from:", clientDir);
});