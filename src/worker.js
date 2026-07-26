/* =====================================================================
 * STORM OPPORTUNITY RADAR — Cloudflare Worker (single file)
 * Digital Identity Architects
 *
 * ---------------------------------------------------------------------
 *  >>> YOU DO NOT PASTE ANY KEYS INTO THIS FILE. <<<
 *
 *  All four keys are set ONE TIME in the Cloudflare dashboard:
 *      Workers & Pages > storm-radar > Settings > Variables and Secrets
 *
 *  The four names you will create there (exact spelling matters):
 *      XWEATHER_CLIENT_ID       <- from xweather.com account page
 *      XWEATHER_CLIENT_SECRET   <- from xweather.com account page
 *      ADMIN_KEY                <- you invent this, any long random string
 *      RESEND_API_KEY           <- optional, only for email alerts
 *
 *  Step-by-step screenshots-level instructions are in SETUP.md.
 * ---------------------------------------------------------------------
 * ===================================================================== */

const CONFIG = {
  // --- Swath clustering ------------------------------------------------
  LINK_MILES: 12,          // two reports join the same swath within this distance
  LINK_MINUTES: 180,       // ...and this much time apart
  BUFFER_MILES: 2.5,       // padding added around the report hull
  MIN_REPORTS: 1,          // 1 = keep single-report swaths (isolated big stones)

  // --- Damage thresholds (inches of hail) ------------------------------
  HAIL_SEVERE: 1.00,       // NWS severe criteria; asphalt shingle bruising starts here
  HAIL_MAX_SCALE: 2.50,    // top of the severity ramp

  // --- Wind thresholds (mph) -------------------------------------------
  WIND_SEVERE: 58,         // NWS severe criteria
  WIND_MAX_SCALE: 90,

  // --- Scoring weights (must total 1.0) --------------------------------
  W_SEVERITY: 0.45,
  W_DENSITY: 0.20,
  W_FOOTPRINT: 0.15,
  W_RECENCY: 0.20,

  DENSITY_FULL: 25,        // report count that maxes the density component
  FOOTPRINT_FULL: 400,     // sq mi that maxes the footprint component
  RECENCY_DAYS: 21,        // sales urgency window

  // --- Ingest ----------------------------------------------------------
  LOOKBACK_HOURS: 36,      // each cron pass re-pulls this window (dedupes on id)
  REBUILD_DAYS: 45,        // swaths recomputed across this trailing window
  REPORT_LIMIT: 500,

  ALERT_MIN_SCORE: 60,     // swaths at/above this trigger licensee alerts
};

const XW_BASE = "https://data.api.xweather.com";
const MI_PER_DEG_LAT = 69.0;

/* ===================== small utilities ============================== */

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
      ...extra,
    },
  });

const bad = (msg, status = 400) => json({ ok: false, error: msg }, status);

const html = (body, extra = {}) =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", ...extra },
  });

const num = (v, d = 0) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : d;
};

const clamp01 = (n) => Math.max(0, Math.min(1, n));

const nowSec = () => Math.floor(Date.now() / 1000);

function miPerDegLon(lat) {
  return Math.cos((lat * Math.PI) / 180) * 69.172;
}

function haversineMi(aLat, aLon, bLat, bLon) {
  const R = 3958.8;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((aLat * Math.PI) / 180) *
      Math.cos((bLat * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function randKey(prefix) {
  const b = crypto.getRandomValues(new Uint8Array(24));
  const s = [...b].map((x) => x.toString(36).padStart(2, "0")).join("").slice(0, 32);
  return `${prefix}_${s}`;
}

function slugify(s) {
  return String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toCsv(rows, columns) {
  const cell = (v) => {
    if (v == null) return "";
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = columns.map((c) => cell(c.label ?? c.key)).join(",");
  const body = rows
    .map((r) => columns.map((c) => cell(c.get ? c.get(r) : r[c.key])).join(","))
    .join("\n");
  return head + "\n" + body + "\n";
}

/* ===================== Xweather API client ========================== */

async function xw(env, path, params = {}) {
  if (!env.XWEATHER_CLIENT_ID || !env.XWEATHER_CLIENT_SECRET) {
    throw new Error(
      "Xweather keys are missing. Add XWEATHER_CLIENT_ID and XWEATHER_CLIENT_SECRET " +
        "under Settings > Variables and Secrets on this Worker."
    );
  }
  const url = new URL(XW_BASE + path);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  url.searchParams.set("client_id", env.XWEATHER_CLIENT_ID);
  url.searchParams.set("client_secret", env.XWEATHER_CLIENT_SECRET);

  const res = await fetch(url.toString(), {
    headers: { accept: "application/json" },
    cf: { cacheTtl: 60, cacheEverything: false },
  });
  const body = await res.json().catch(() => null);

  if (!body) throw new Error(`Xweather returned a non-JSON response (HTTP ${res.status}).`);
  if (body.success === false) {
    const code = body.error?.code || "unknown";
    // "warn_no_data" just means nothing happened in that box — not a failure.
    if (code === "warn_no_data") return [];
    throw new Error(`Xweather ${code}: ${body.error?.description || "request failed"}`);
  }
  return Array.isArray(body.response) ? body.response : body.response ? [body.response] : [];
}

/** Local storm reports (NWS LSR) — hail and wind, inside a territory circle. */
async function fetchStormReports(env, territory, hours) {
  return xw(env, "/stormreports/search", {
    p: `${territory.center_lat},${territory.center_lon}`,
    radius: `${territory.radius_mi}mi`,
    from: `-${hours}hours`,
    to: "now",
    filter: "hail;wind",
    limit: CONFIG.REPORT_LIMIT,
    sort: "dt:-1",
  });
}

/** Live NEXRAD-derived cells carrying a hail signature — the "happening now" layer. */
async function fetchStormCells(env, territory) {
  return xw(env, "/stormcells/search", {
    p: `${territory.center_lat},${territory.center_lon}`,
    radius: `${territory.radius_mi}mi`,
    filter: "hail",
    limit: 100,
  });
}

/** Hourly modelled hail history at one point — the door-knock verification lookup. */
async function fetchHailArchive(env, lat, lon, fromISO, toISO) {
  return xw(env, `/hail/archive/${lat},${lon}`, { from: fromISO, to: toISO, limit: 200 });
}

/** Resolve a free-text place / ZIP to coordinates using Xweather's own places index. */
async function resolvePlace(env, query) {
  const r = await xw(env, `/places/${encodeURIComponent(query)}`, {});
  const p = r[0];
  if (!p) return null;
  return {
    lat: p.loc?.lat,
    lon: p.loc?.long,
    name: [p.place?.name, p.place?.state].filter(Boolean).join(", ").toUpperCase(),
  };
}

/* ===================== normalisation ================================ */

function normalizeReport(raw, territoryId) {
  const rep = raw.report || {};
  const det = rep.detail || {};
  const hail = num(det.hailIN, 0);
  const wind = num(det.windSpeedMPH, 0);
  return {
    id: raw.id,
    territory_id: territoryId,
    cat: rep.cat || "other",
    type: rep.type || "",
    ts: num(rep.timestamp, 0),
    dt_iso: rep.dateTimeISO || "",
    lat: num(raw.loc?.lat),
    lon: num(raw.loc?.long),
    hail_in: hail,
    wind_mph: wind,
    place: raw.place?.name || rep.name || "",
    county: raw.place?.county || "",
    state: (raw.place?.state || "").toUpperCase(),
    detail_text: det.text || "",
    comments: rep.comments || "",
    reporter: rep.reporter || "",
  };
}

/* ===================== geometry ===================================== */

function convexHull(points) {
  if (points.length < 3) return points.slice();
  const pts = points
    .map((p) => [p.lon, p.lat])
    .sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] - b[0]));
  const cross = (o, a, b) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0)
      lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0)
      upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper).map(([lon, lat]) => ({ lat, lon }));
}

/** Push every hull vertex outward from the centroid, then close the ring. */
function bufferRing(ring, centroid, miles) {
  const out = ring.map((p) => {
    const dLat = p.lat - centroid.lat;
    const dLon = p.lon - centroid.lon;
    const yMi = dLat * MI_PER_DEG_LAT;
    const xMi = dLon * miPerDegLon(centroid.lat);
    const len = Math.hypot(xMi, yMi) || 1;
    const ux = xMi / len;
    const uy = yMi / len;
    return {
      lat: p.lat + (uy * miles) / MI_PER_DEG_LAT,
      lon: p.lon + (ux * miles) / miPerDegLon(centroid.lat),
    };
  });
  if (out.length) out.push({ ...out[0] });
  return out;
}

/** Fallback for 1–2 report clusters: an N-gon around the mean position. */
function circleRing(centroid, miles, steps = 24) {
  const ring = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    ring.push({
      lat: centroid.lat + (Math.sin(a) * miles) / MI_PER_DEG_LAT,
      lon: centroid.lon + (Math.cos(a) * miles) / miPerDegLon(centroid.lat),
    });
  }
  return ring;
}

/** Hail swaths are corridors, not blobs. Offset the time-ordered storm track
 *  perpendicular by half the buffer width on each side and return the vertices. */
function corridorVertices(track, halfWidthMi) {
  const left = [];
  const right = [];
  for (let i = 0; i < track.length; i++) {
    const a = track[Math.max(0, i - 1)];
    const b = track[Math.min(track.length - 1, i + 1)];
    const lat0 = track[i].lat;
    let dx = (b.lon - a.lon) * miPerDegLon(lat0);
    let dy = (b.lat - a.lat) * MI_PER_DEG_LAT;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) { dx = 1; dy = 0; } else { dx /= len; dy /= len; }
    const px = -dy;
    const py = dx;
    const dLat = (py * halfWidthMi) / MI_PER_DEG_LAT;
    const dLon = (px * halfWidthMi) / miPerDegLon(lat0);
    left.push({ lat: track[i].lat + dLat, lon: track[i].lon + dLon });
    right.push({ lat: track[i].lat - dLat, lon: track[i].lon - dLon });
  }
  return left.concat(right.reverse());
}

function ringAreaSqMi(ring) {
  if (ring.length < 4) return 0;
  const lat0 = ring[0].lat;
  let s = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const x1 = ring[i].lon * miPerDegLon(lat0);
    const y1 = ring[i].lat * MI_PER_DEG_LAT;
    const x2 = ring[i + 1].lon * miPerDegLon(lat0);
    const y2 = ring[i + 1].lat * MI_PER_DEG_LAT;
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s / 2);
}

/* ===================== clustering + scoring ========================= */

function clusterReports(reports) {
  const parent = reports.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  for (let i = 0; i < reports.length; i++) {
    for (let j = i + 1; j < reports.length; j++) {
      const a = reports[i];
      const b = reports[j];
      if (Math.abs(a.ts - b.ts) > CONFIG.LINK_MINUTES * 60) continue;
      if (haversineMi(a.lat, a.lon, b.lat, b.lon) > CONFIG.LINK_MILES) continue;
      union(i, j);
    }
  }

  const groups = new Map();
  reports.forEach((r, i) => {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(r);
  });
  return [...groups.values()].filter((g) => g.length >= CONFIG.MIN_REPORTS);
}

function scoreSwath({ maxHail, maxWind, count, areaSqMi, endedTs }) {
  const hailSev = clamp01(
    (maxHail - CONFIG.HAIL_SEVERE) / (CONFIG.HAIL_MAX_SCALE - CONFIG.HAIL_SEVERE)
  );
  const windSev = clamp01(
    (maxWind - CONFIG.WIND_SEVERE) / (CONFIG.WIND_MAX_SCALE - CONFIG.WIND_SEVERE)
  );
  // Hail drives roof replacement; wind counts for 70% of hail on the same ramp.
  const severity = Math.max(hailSev, windSev * 0.7);

  const density = clamp01(count / CONFIG.DENSITY_FULL);
  const footprint = clamp01(areaSqMi / CONFIG.FOOTPRINT_FULL);
  const ageDays = (nowSec() - endedTs) / 86400;
  const recency = clamp01(1 - ageDays / CONFIG.RECENCY_DAYS);

  const score =
    CONFIG.W_SEVERITY * severity +
    CONFIG.W_DENSITY * density +
    CONFIG.W_FOOTPRINT * footprint +
    CONFIG.W_RECENCY * recency;

  return Math.round(score * 100);
}

function tierFor(score) {
  if (score >= 80) return "deploy";
  if (score >= 60) return "canvass";
  if (score >= 40) return "monitor";
  return "low";
}

const TIER_LABEL = {
  deploy: "Deploy crews",
  canvass: "Canvass now",
  monitor: "Monitor",
  low: "Low priority",
};

function buildSwath(group, territoryId) {
  const pts = group.map((r) => ({ lat: r.lat, lon: r.lon }));
  const centroid = {
    lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length,
    lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length,
  };

  let ring;
  if (pts.length === 1) {
    ring = circleRing(centroid, CONFIG.BUFFER_MILES);
  } else {
    // Track in time order, then take everything the storm plausibly touched:
    // the padded corridor along its path, plus the padded hull of the reports.
    const track = group.slice().sort((a, b) => a.ts - b.ts).map((r) => ({ lat: r.lat, lon: r.lon }));
    const vertices = corridorVertices(track, CONFIG.BUFFER_MILES);
    const hull = convexHull(pts);
    if (hull.length >= 3) vertices.push(...bufferRing(hull, centroid, CONFIG.BUFFER_MILES));
    const outer = convexHull(vertices);
    ring = outer.length >= 3 ? outer.concat([{ ...outer[0] }]) : circleRing(centroid, CONFIG.BUFFER_MILES);
  }

  const areaSqMi = ringAreaSqMi(ring);
  const maxHail = Math.max(...group.map((r) => r.hail_in), 0);
  const maxWind = Math.max(...group.map((r) => r.wind_mph), 0);
  const startedTs = Math.min(...group.map((r) => r.ts));
  const endedTs = Math.max(...group.map((r) => r.ts));

  const placeCounts = new Map();
  for (const r of group) {
    const label = [r.place, r.state].filter(Boolean).join(", ").toUpperCase();
    if (label) placeCounts.set(label, (placeCounts.get(label) || 0) + 1);
  }
  const places = [...placeCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  const counties = [
    ...new Set(group.map((r) => (r.county ? `${r.county} CO, ${r.state}` : "")).filter(Boolean)),
  ];

  const score = scoreSwath({ maxHail, maxWind, count: group.length, areaSqMi, endedTs });

  return {
    id: `sw_${territoryId}_${startedTs}_${Math.round(centroid.lat * 1000)}_${Math.round(
      centroid.lon * 1000
    )}`,
    territory_id: territoryId,
    started_ts: startedTs,
    ended_ts: endedTs,
    max_hail_in: maxHail,
    max_wind_mph: maxWind,
    report_count: group.length,
    area_sq_mi: Math.round(areaSqMi * 10) / 10,
    score,
    tier: tierFor(score),
    centroid_lat: Math.round(centroid.lat * 100000) / 100000,
    centroid_lon: Math.round(centroid.lon * 100000) / 100000,
    geojson: JSON.stringify({
      type: "Polygon",
      coordinates: [ring.map((p) => [Math.round(p.lon * 1e5) / 1e5, Math.round(p.lat * 1e5) / 1e5])],
    }),
    places: JSON.stringify(places.slice(0, 40)),
    counties: JSON.stringify(counties.slice(0, 20)),
    report_ids: JSON.stringify(group.map((r) => r.id)),
  };
}

/* ===================== database access ============================== */

async function getTerritories(env, onlyActive = true) {
  const q = onlyActive
    ? "SELECT * FROM territories WHERE active = 1 ORDER BY name"
    : "SELECT * FROM territories ORDER BY name";
  const { results } = await env.DB.prepare(q).all();
  return results || [];
}

async function saveReports(env, reports) {
  if (!reports.length) return 0;
  const stmt = env.DB.prepare(
    `INSERT INTO reports
      (id, territory_id, cat, type, ts, dt_iso, lat, lon, hail_in, wind_mph,
       place, county, state, detail_text, comments, reporter, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       hail_in = excluded.hail_in,
       wind_mph = excluded.wind_mph,
       comments = excluded.comments`
  );
  const batch = reports.map((r) =>
    stmt.bind(
      r.id, r.territory_id, r.cat, r.type, r.ts, r.dt_iso, r.lat, r.lon,
      r.hail_in, r.wind_mph, r.place, r.county, r.state, r.detail_text,
      r.comments, r.reporter, nowSec()
    )
  );
  await env.DB.batch(batch);
  return batch.length;
}

async function saveSwaths(env, swaths) {
  if (!swaths.length) return { inserted: 0, newIds: [] };
  const existing = await env.DB.prepare(
    `SELECT id FROM swaths WHERE territory_id = ?`
  ).bind(swaths[0].territory_id).all();
  const known = new Set((existing.results || []).map((r) => r.id));
  const newIds = swaths.filter((s) => !known.has(s.id)).map((s) => s.id);

  const stmt = env.DB.prepare(
    `INSERT INTO swaths
      (id, territory_id, started_ts, ended_ts, max_hail_in, max_wind_mph,
       report_count, area_sq_mi, score, tier, centroid_lat, centroid_lon,
       geojson, places, counties, report_ids, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       ended_ts = excluded.ended_ts,
       max_hail_in = excluded.max_hail_in,
       max_wind_mph = excluded.max_wind_mph,
       report_count = excluded.report_count,
       area_sq_mi = excluded.area_sq_mi,
       score = excluded.score,
       tier = excluded.tier,
       geojson = excluded.geojson,
       places = excluded.places,
       counties = excluded.counties,
       report_ids = excluded.report_ids,
       updated_at = excluded.updated_at`
  );
  await env.DB.batch(
    swaths.map((s) =>
      stmt.bind(
        s.id, s.territory_id, s.started_ts, s.ended_ts, s.max_hail_in, s.max_wind_mph,
        s.report_count, s.area_sq_mi, s.score, s.tier, s.centroid_lat, s.centroid_lon,
        s.geojson, s.places, s.counties, s.report_ids, nowSec(), nowSec()
      )
    )
  );
  return { inserted: swaths.length, newIds };
}

async function logIngest(env, row) {
  await env.DB.prepare(
    `INSERT INTO ingest_log (ran_at, territory_id, fetched, saved, swaths, error)
     VALUES (?,?,?,?,?,?)`
  ).bind(nowSec(), row.territory_id, row.fetched, row.saved, row.swaths, row.error || null).run();
}

/* ===================== ingest pipeline ============================== */

async function rebuildSwathsForTerritory(env, territoryId) {
  const since = nowSec() - CONFIG.REBUILD_DAYS * 86400;
  const { results } = await env.DB.prepare(
    `SELECT * FROM reports WHERE territory_id = ? AND ts >= ? ORDER BY ts ASC`
  ).bind(territoryId, since).all();

  const reports = (results || []).filter((r) => r.lat && r.lon);
  if (!reports.length) return { inserted: 0, newIds: [] };

  const groups = clusterReports(reports);
  const swaths = groups.map((g) => buildSwath(g, territoryId));
  return saveSwaths(env, swaths);
}

async function runIngest(env, { territoryId = null, hours = CONFIG.LOOKBACK_HOURS } = {}) {
  const territories = (await getTerritories(env)).filter(
    (t) => !territoryId || t.id === territoryId
  );
  const summary = [];

  for (const t of territories) {
    let fetched = 0, saved = 0, swathCount = 0, error = null;
    try {
      const raw = await fetchStormReports(env, t, hours);
      fetched = raw.length;
      const normalized = raw
        .map((r) => normalizeReport(r, t.id))
        .filter((r) => r.id && r.lat && r.lon && r.ts);
      saved = await saveReports(env, normalized);
      const res = await rebuildSwathsForTerritory(env, t.id);
      swathCount = res.inserted;

      if (res.newIds.length) {
        await maybeAlert(env, t, res.newIds);
      }
    } catch (e) {
      error = e.message || String(e);
    }
    await logIngest(env, {
      territory_id: t.id, fetched, saved, swaths: swathCount, error,
    });
    summary.push({ territory: t.name, fetched, saved, swaths: swathCount, error });
  }
  return summary;
}

/* ===================== alerts (optional) ============================ */

async function maybeAlert(env, territory, newSwathIds) {
  if (!env.RESEND_API_KEY) return;
  const placeholders = newSwathIds.map(() => "?").join(",");
  const { results: swaths } = await env.DB.prepare(
    `SELECT * FROM swaths WHERE id IN (${placeholders}) AND score >= ? ORDER BY score DESC`
  ).bind(...newSwathIds, CONFIG.ALERT_MIN_SCORE).all();
  if (!swaths || !swaths.length) return;

  const { results: recips } = await env.DB.prepare(
    `SELECT DISTINCT l.email, l.company
       FROM licensees l
       JOIN licenses lic ON lic.licensee_id = l.id
      WHERE lic.territory_id = ? AND lic.active = 1 AND l.status = 'active' AND l.email <> ''`
  ).bind(territory.id).all();
  if (!recips || !recips.length) return;

  const lines = swaths.map((s) => {
    const places = JSON.parse(s.places || "[]").slice(0, 6).join(" | ");
    return `${TIER_LABEL[s.tier]} (${s.score}/100) — hail to ${s.max_hail_in.toFixed(2)}", ` +
      `${s.report_count} reports across ~${s.area_sq_mi} sq mi. ${places}`;
  });

  const body =
    `New storm activity in ${territory.name}\n\n` +
    lines.join("\n\n") +
    `\n\nOpen the radar: ${env.PUBLIC_BASE_URL || ""}/dashboard\n`;

  for (const r of recips) {
    try {
      await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: env.ALERT_FROM || "radar@example.com",
          to: [r.email],
          subject: `Storm Radar: ${swaths.length} new swath${swaths.length > 1 ? "s" : ""} — ${territory.name}`,
          text: body,
        }),
      });
      await env.DB.prepare(
        `INSERT INTO alerts (swath_id, email, sent_at) VALUES (?,?,?)`
      ).bind(swaths[0].id, r.email, nowSec()).run();
    } catch (_) { /* alerting must never break ingest */ }
  }
}

/* ===================== auth ========================================= */

function adminOk(request, env) {
  const key = request.headers.get("x-admin-key") ||
    new URL(request.url).searchParams.get("admin_key");
  return Boolean(env.ADMIN_KEY) && key === env.ADMIN_KEY;
}

async function authClient(request, env) {
  const url = new URL(request.url);
  const key =
    request.headers.get("x-api-key") ||
    url.searchParams.get("key") ||
    (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!key) return null;

  const row = await env.DB.prepare(
    `SELECT k.key, k.licensee_id, l.company, l.name, l.status
       FROM api_keys k JOIN licensees l ON l.id = k.licensee_id
      WHERE k.key = ? AND k.revoked = 0`
  ).bind(key).first();
  if (!row || row.status !== "active") return null;

  await env.DB.prepare(`UPDATE api_keys SET last_used_at = ? WHERE key = ?`)
    .bind(nowSec(), key).run();

  const { results } = await env.DB.prepare(
    `SELECT t.* FROM territories t
       JOIN licenses lic ON lic.territory_id = t.id
      WHERE lic.licensee_id = ? AND lic.active = 1`
  ).bind(row.licensee_id).all();

  return { ...row, territories: results || [] };
}

/* ===================== query helpers ================================ */

async function querySwaths(env, territoryIds, { days = 30, minScore = 0, limit = 200 }) {
  if (!territoryIds.length) return [];
  const ph = territoryIds.map(() => "?").join(",");
  const since = nowSec() - days * 86400;
  const { results } = await env.DB.prepare(
    `SELECT s.*, t.name AS territory_name, t.slug AS territory_slug
       FROM swaths s JOIN territories t ON t.id = s.territory_id
      WHERE s.territory_id IN (${ph}) AND s.ended_ts >= ? AND s.score >= ?
      ORDER BY s.score DESC, s.ended_ts DESC
      LIMIT ?`
  ).bind(...territoryIds, since, minScore, limit).all();

  return (results || []).map((s) => ({
    ...s,
    places: JSON.parse(s.places || "[]"),
    counties: JSON.parse(s.counties || "[]"),
    geometry: JSON.parse(s.geojson || "null"),
    tier_label: TIER_LABEL[s.tier],
    started_iso: new Date(s.started_ts * 1000).toISOString(),
    ended_iso: new Date(s.ended_ts * 1000).toISOString(),
  }));
}

async function queryReports(env, territoryIds, { days = 14, limit = 1000 }) {
  if (!territoryIds.length) return [];
  const ph = territoryIds.map(() => "?").join(",");
  const since = nowSec() - days * 86400;
  const { results } = await env.DB.prepare(
    `SELECT * FROM reports
      WHERE territory_id IN (${ph}) AND ts >= ?
      ORDER BY ts DESC LIMIT ?`
  ).bind(...territoryIds, since, limit).all();
  return results || [];
}

/* ===================== router ======================================= */

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runIngest(env));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "content-type, x-api-key, x-admin-key, authorization",
          "access-control-allow-methods": "GET, POST, OPTIONS",
        },
      });
    }

    try {
      /* ---------- public pages ---------- */
      if (path === "/") return Response.redirect(url.origin + "/dashboard", 302);
      if (path === "/dashboard") return html(dashboardHtml());
      if (path === "/health") {
        const t = await env.DB.prepare("SELECT COUNT(*) AS n FROM territories").first();
        const s = await env.DB.prepare("SELECT COUNT(*) AS n FROM swaths").first();
        const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM reports").first();
        const last = await env.DB.prepare(
          "SELECT ran_at, error FROM ingest_log ORDER BY id DESC LIMIT 1"
        ).first();
        return json({
          ok: true,
          keys_configured: {
            xweather: Boolean(env.XWEATHER_CLIENT_ID && env.XWEATHER_CLIENT_SECRET),
            admin: Boolean(env.ADMIN_KEY),
            email_alerts: Boolean(env.RESEND_API_KEY),
          },
          territories: t?.n ?? 0,
          swaths: s?.n ?? 0,
          reports: r?.n ?? 0,
          last_ingest: last ? new Date(last.ran_at * 1000).toISOString() : null,
          last_ingest_error: last?.error || null,
        });
      }

      /* ---------- public embed widget (WordPress) ---------- */
      if (path.startsWith("/embed/")) {
        const slug = path.split("/")[2];
        if (request.method === "POST") return handleEmbedLead(request, env, slug);
        return handleEmbedPage(env, slug);
      }

      /* ---------- licensee API ---------- */
      if (path.startsWith("/api/v1/")) {
        const client = await authClient(request, env);
        if (!client) return bad("Invalid or missing API key.", 401);
        const ids = client.territories.map((t) => t.id);
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get("days") || "30", 10)));
        const minScore = Math.max(0, parseInt(url.searchParams.get("min_score") || "0", 10));

        if (path === "/api/v1/me") {
          return json({
            ok: true,
            company: client.company,
            contact: client.name,
            territories: client.territories.map((t) => ({
              id: t.id, name: t.name, slug: t.slug,
              center: [t.center_lat, t.center_lon], radius_mi: t.radius_mi,
            })),
          });
        }

        if (path === "/api/v1/swaths") {
          const rows = await querySwaths(env, ids, { days, minScore });
          return json({ ok: true, count: rows.length, swaths: rows });
        }

        if (path === "/api/v1/swaths.geojson") {
          const rows = await querySwaths(env, ids, { days, minScore });
          return json({
            type: "FeatureCollection",
            features: rows.map((s) => ({
              type: "Feature",
              geometry: s.geometry,
              properties: {
                id: s.id, score: s.score, tier: s.tier, tier_label: s.tier_label,
                max_hail_in: s.max_hail_in, max_wind_mph: s.max_wind_mph,
                report_count: s.report_count, area_sq_mi: s.area_sq_mi,
                started: s.started_iso, ended: s.ended_iso,
                territory: s.territory_name, places: s.places,
              },
            })),
          });
        }

        if (path === "/api/v1/swaths.csv") {
          const rows = await querySwaths(env, ids, { days, minScore });
          const csv = toCsv(rows, [
            { key: "id", label: "swath_id" },
            { key: "territory_name", label: "territory" },
            { key: "tier_label", label: "action" },
            { key: "score", label: "opportunity_score" },
            { key: "max_hail_in", label: "max_hail_inches" },
            { key: "max_wind_mph", label: "max_wind_mph" },
            { key: "report_count", label: "storm_reports" },
            { key: "area_sq_mi", label: "footprint_sq_mi" },
            { key: "centroid_lat", label: "center_lat" },
            { key: "centroid_lon", label: "center_lon" },
            { key: "started_iso", label: "first_report_utc" },
            { key: "ended_iso", label: "last_report_utc" },
            { label: "towns_hit", get: (r) => r.places.join(" | ") },
            { label: "counties", get: (r) => r.counties.join(" | ") },
          ]);
          return new Response(csv, {
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "content-disposition": `attachment; filename="storm-swaths-${new Date()
                .toISOString().slice(0, 10)}.csv"`,
              "access-control-allow-origin": "*",
            },
          });
        }

        if (path === "/api/v1/reports") {
          const rows = await queryReports(env, ids, { days });
          return json({ ok: true, count: rows.length, reports: rows });
        }

        if (path === "/api/v1/reports.csv") {
          const rows = await queryReports(env, ids, { days });
          const csv = toCsv(rows, [
            { key: "dt_iso", label: "report_time" },
            { key: "cat", label: "type" },
            { key: "hail_in", label: "hail_inches" },
            { key: "wind_mph", label: "wind_mph" },
            { key: "place", label: "nearest_place" },
            { key: "county", label: "county" },
            { key: "state", label: "state" },
            { key: "lat", label: "latitude" },
            { key: "lon", label: "longitude" },
            { key: "comments", label: "nws_comments" },
            { key: "reporter", label: "source" },
          ]);
          return new Response(csv, {
            headers: {
              "content-type": "text/csv; charset=utf-8",
              "content-disposition": `attachment; filename="storm-reports-${new Date()
                .toISOString().slice(0, 10)}.csv"`,
              "access-control-allow-origin": "*",
            },
          });
        }

        // Address-level verification. NOTE: /hail/archive bills at a 12x
        // multiplier on the Xweather plan — this is the one metered call.
        if (path === "/api/v1/lookup") {
          const q = url.searchParams.get("address") || url.searchParams.get("q");
          if (!q) return bad("Pass ?address= a street address, city or ZIP.");
          const place = await resolvePlace(env, q);
          if (!place) return bad("Could not resolve that location.", 404);

          const back = Math.min(365, Math.max(1, parseInt(url.searchParams.get("days") || "365", 10)));
          const to = new Date();
          const from = new Date(to.getTime() - back * 86400000);
          const periods = [];
          // hail/archive returns 24h per request; sample the days with known activity.
          const { results: hits } = await env.DB.prepare(
            `SELECT DISTINCT date(ended_ts, 'unixepoch') AS d, ended_ts
               FROM swaths WHERE territory_id IN (${ids.map(() => "?").join(",")})
                AND ended_ts >= ? ORDER BY ended_ts DESC LIMIT 5`
          ).bind(...ids, Math.floor(from.getTime() / 1000)).all();

          for (const h of hits || []) {
            const dayStart = new Date(h.ended_ts * 1000);
            dayStart.setUTCHours(0, 0, 0, 0);
            const dayEnd = new Date(dayStart.getTime() + 86399000);
            const res = await fetchHailArchive(
              env, place.lat, place.lon,
              dayStart.toISOString(), dayEnd.toISOString()
            );
            for (const rec of res) {
              for (const p of rec.periods || []) {
                if (num(p.maxSizeIN) > 0) {
                  periods.push({
                    time: p.dateTimeISO,
                    hail_in: num(p.maxSizeIN),
                    prob_severe: num(p.probSevere),
                  });
                }
              }
            }
          }
          periods.sort((a, b) => (a.time < b.time ? 1 : -1));
          const maxHail = periods.reduce((m, p) => Math.max(m, p.hail_in), 0);
          return json({
            ok: true,
            location: place,
            searched_days: back,
            max_hail_in: Math.round(maxHail * 100) / 100,
            damage_likely: maxHail >= CONFIG.HAIL_SEVERE,
            events: periods.slice(0, 100),
            note: "Modelled radar-derived hail. Verify on site before filing a claim.",
          });
        }

        return bad("Unknown API route.", 404);
      }

      /* ---------- admin ---------- */
      if (path.startsWith("/admin/")) {
        if (!adminOk(request, env)) return bad("Admin key required.", 401);
        return handleAdmin(request, env, path, url);
      }

      return bad("Not found.", 404);
    } catch (e) {
      return json({ ok: false, error: e.message || String(e) }, 500);
    }
  },
};

/* ===================== admin handlers =============================== */

async function handleAdmin(request, env, path, url) {
  const body = request.method === "POST"
    ? await request.json().catch(() => ({}))
    : Object.fromEntries(url.searchParams);

  if (path === "/admin/ingest") {
    const out = await runIngest(env, {
      territoryId: body.territory_id ? Number(body.territory_id) : null,
      hours: body.hours ? Number(body.hours) : CONFIG.LOOKBACK_HOURS,
    });
    return json({ ok: true, ran: out });
  }

  if (path === "/admin/backfill") {
    // Pull a longer history once, right after launch.
    const hours = Math.min(24 * 120, Number(body.hours || 24 * 30));
    const out = await runIngest(env, {
      territoryId: body.territory_id ? Number(body.territory_id) : null,
      hours,
    });
    return json({ ok: true, hours, ran: out });
  }

  if (path === "/admin/territories") {
    if (request.method === "POST") {
      const name = body.name;
      if (!name) return bad("name is required");
      const slug = body.slug ? slugify(body.slug) : slugify(name);
      await env.DB.prepare(
        `INSERT INTO territories (name, slug, center_lat, center_lon, radius_mi, state, price_monthly, active, created_at)
         VALUES (?,?,?,?,?,?,?,1,?)
         ON CONFLICT(slug) DO UPDATE SET
           name=excluded.name, center_lat=excluded.center_lat, center_lon=excluded.center_lon,
           radius_mi=excluded.radius_mi, state=excluded.state, price_monthly=excluded.price_monthly`
      ).bind(
        name, slug, num(body.center_lat), num(body.center_lon),
        num(body.radius_mi, 60), (body.state || "").toUpperCase(),
        num(body.price_monthly, 0), nowSec()
      ).run();
      const row = await env.DB.prepare(`SELECT * FROM territories WHERE slug = ?`).bind(slug).first();
      return json({ ok: true, territory: row });
    }
    return json({ ok: true, territories: await getTerritories(env, false) });
  }

  if (path === "/admin/licensees") {
    if (request.method === "POST") {
      if (!body.company) return bad("company is required");
      const res = await env.DB.prepare(
        `INSERT INTO licensees (name, company, email, phone, status, plan, price_monthly, created_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).bind(
        body.name || "", body.company, body.email || "", body.phone || "",
        body.status || "active", body.plan || "territory",
        num(body.price_monthly, 0), nowSec()
      ).run();
      const licenseeId = res.meta.last_row_id;

      const key = randKey("sor");
      await env.DB.prepare(
        `INSERT INTO api_keys (key, licensee_id, label, created_at, revoked) VALUES (?,?,?,?,0)`
      ).bind(key, licenseeId, body.company, nowSec()).run();

      const territoryIds = Array.isArray(body.territory_ids)
        ? body.territory_ids
        : body.territory_id ? [body.territory_id] : [];
      for (const tid of territoryIds) {
        await env.DB.prepare(
          `INSERT INTO licenses (licensee_id, territory_id, starts_on, active) VALUES (?,?,?,1)`
        ).bind(licenseeId, Number(tid), nowSec()).run();
      }

      return json({
        ok: true,
        licensee_id: licenseeId,
        api_key: key,
        note: "Give this API key to the client. It is shown once here; you can always mint another.",
      });
    }
    const { results } = await env.DB.prepare(
      `SELECT l.*, GROUP_CONCAT(t.name, ' | ') AS territories
         FROM licensees l
         LEFT JOIN licenses lic ON lic.licensee_id = l.id AND lic.active = 1
         LEFT JOIN territories t ON t.id = lic.territory_id
        GROUP BY l.id ORDER BY l.created_at DESC`
    ).all();
    return json({ ok: true, licensees: results || [] });
  }

  if (path === "/admin/keys") {
    if (request.method === "POST") {
      if (!body.licensee_id) return bad("licensee_id is required");
      const key = randKey("sor");
      await env.DB.prepare(
        `INSERT INTO api_keys (key, licensee_id, label, created_at, revoked) VALUES (?,?,?,?,0)`
      ).bind(key, Number(body.licensee_id), body.label || "", nowSec()).run();
      return json({ ok: true, api_key: key });
    }
    const { results } = await env.DB.prepare(
      `SELECT k.key, k.label, k.revoked, k.last_used_at, l.company
         FROM api_keys k JOIN licensees l ON l.id = k.licensee_id ORDER BY k.created_at DESC`
    ).all();
    return json({ ok: true, keys: results || [] });
  }

  if (path === "/admin/revoke") {
    if (!body.key) return bad("key is required");
    await env.DB.prepare(`UPDATE api_keys SET revoked = 1 WHERE key = ?`).bind(body.key).run();
    return json({ ok: true, revoked: body.key });
  }

  if (path === "/admin/license") {
    if (!body.licensee_id || !body.territory_id) return bad("licensee_id and territory_id required");
    await env.DB.prepare(
      `INSERT INTO licenses (licensee_id, territory_id, starts_on, active) VALUES (?,?,?,1)`
    ).bind(Number(body.licensee_id), Number(body.territory_id), nowSec()).run();
    return json({ ok: true });
  }

  if (path === "/admin/leads") {
    const { results } = await env.DB.prepare(
      `SELECT le.*, t.name AS territory FROM embed_leads le
         LEFT JOIN territories t ON t.id = le.territory_id
        ORDER BY le.created_at DESC LIMIT 500`
    ).all();
    return json({ ok: true, leads: results || [] });
  }

  if (path === "/admin/log") {
    const { results } = await env.DB.prepare(
      `SELECT * FROM ingest_log ORDER BY id DESC LIMIT 100`
    ).all();
    return json({ ok: true, log: results || [] });
  }

  return bad("Unknown admin route.", 404);
}

/* ===================== embed handlers =============================== */

async function handleEmbedPage(env, slug) {
  const t = await env.DB.prepare(
    `SELECT * FROM territories WHERE slug = ? AND active = 1`
  ).bind(slug).first();
  if (!t) return html(embedHtml(null, []), { "x-frame-options": "" });

  const swaths = await querySwaths(env, [t.id], { days: 45, minScore: 40, limit: 12 });
  return html(embedHtml(t, swaths), {
    "content-security-policy": "frame-ancestors *",
    "cache-control": "public, max-age=600",
  });
}

async function handleEmbedLead(request, env, slug) {
  const t = await env.DB.prepare(`SELECT id FROM territories WHERE slug = ?`).bind(slug).first();
  const body = await request.json().catch(() => ({}));
  if (!body.email && !body.phone) return bad("Enter an email address or phone number.");
  await env.DB.prepare(
    `INSERT INTO embed_leads (territory_id, name, email, phone, address, note, created_at)
     VALUES (?,?,?,?,?,?,?)`
  ).bind(
    t?.id || null, (body.name || "").slice(0, 120), (body.email || "").slice(0, 160),
    (body.phone || "").slice(0, 40), (body.address || "").slice(0, 240),
    (body.note || "").slice(0, 500), nowSec()
  ).run();
  return json({ ok: true });
}

/* ===================== dashboard UI ================================= */

function dashboardHtml() {
  return [
'<!doctype html><html lang="en"><head>',
'<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
'<title>Storm Opportunity Radar</title>',
'<link rel="preconnect" href="https://fonts.googleapis.com">',
'<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>',
'<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans+Condensed:wght@600;700&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">',
'<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">',
'<style>',
':root{',
'--chart:#E7EBE4;--panel:#F5F7F2;--ink:#14211F;--ink2:#53635D;--rule:#C3CCC4;',
'--signal:#1F4E5F;--deploy:#B15FB5;--canvass:#C4453C;--monitor:#E08A2E;--low:#4E9A51;',
'--mono:"IBM Plex Mono",ui-monospace,monospace;',
'--disp:"IBM Plex Sans Condensed",system-ui,sans-serif;',
'--body:"IBM Plex Sans",system-ui,sans-serif;}',
'*{box-sizing:border-box}',
'body{margin:0;background:var(--chart);color:var(--ink);font-family:var(--body);font-size:15px;line-height:1.5}',
'a{color:var(--signal)}',
'header{border-bottom:2px solid var(--ink);padding:18px 22px 12px;display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;justify-content:space-between}',
'h1{font-family:var(--disp);font-weight:700;font-size:30px;letter-spacing:.055em;text-transform:uppercase;margin:0;line-height:1}',
'.sub{font-family:var(--mono);font-size:11px;letter-spacing:.13em;text-transform:uppercase;color:var(--ink2);margin-top:6px}',
'.wrap{padding:0 22px 60px;max-width:1420px;margin:0 auto}',
'.ramp{margin:20px 0 6px;border:1px solid var(--rule);background:var(--panel)}',
'.ramp-head{display:flex;justify-content:space-between;font-family:var(--mono);font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--ink2);padding:8px 10px 6px;border-bottom:1px solid var(--rule)}',
'.ramp-bar{position:relative;height:46px}',
'.ramp-seg{position:absolute;top:0;bottom:0;display:flex;align-items:flex-end;padding:0 0 5px 7px;font-family:var(--mono);font-size:10px;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.92)}',
'.tick{position:absolute;top:0;width:2px;height:100%;background:var(--ink);opacity:.85}',
'.tick::after{content:"";position:absolute;top:-4px;left:-3px;width:8px;height:8px;background:var(--ink);transform:rotate(45deg)}',
'.grid{display:grid;grid-template-columns:1.15fr .85fr;gap:22px;margin-top:22px;align-items:start}',
'@media(max-width:980px){.grid{grid-template-columns:1fr}}',
'#map{height:min(70vh,620px);border:1px solid var(--ink);background:#dfe4dc;position:sticky;top:14px}',
'.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:16px 0 10px}',
'button,select,input{font-family:var(--body);font-size:14px}',
'button{background:var(--signal);color:#fff;border:none;padding:9px 15px;cursor:pointer;letter-spacing:.02em}',
'button.ghost{background:transparent;color:var(--signal);border:1px solid var(--signal)}',
'button:hover{filter:brightness(1.12)}',
'select,input[type=text]{background:var(--panel);border:1px solid var(--rule);padding:8px 10px;color:var(--ink)}',
'.card{border:1px solid var(--rule);border-left-width:7px;background:var(--panel);padding:13px 15px;margin-bottom:11px}',
'.card.deploy{border-left-color:var(--deploy)}.card.canvass{border-left-color:var(--canvass)}',
'.card.monitor{border-left-color:var(--monitor)}.card.low{border-left-color:var(--low)}',
'.card.on{outline:2px solid var(--ink);outline-offset:-1px}',
'.card h3{font-family:var(--disp);font-size:19px;letter-spacing:.03em;text-transform:uppercase;margin:0 0 3px}',
'.score{font-family:var(--mono);font-weight:600;font-size:26px;float:right;line-height:1}',
'.meta{font-family:var(--mono);font-size:11.5px;color:var(--ink2);letter-spacing:.04em;margin:6px 0}',
'.stats{display:flex;flex-wrap:wrap;gap:14px;margin:9px 0 6px;font-family:var(--mono);font-size:12.5px}',
'.stats b{display:block;font-size:17px;font-weight:600}',
'.stats span{color:var(--ink2);font-size:10px;letter-spacing:.13em;text-transform:uppercase}',
'.places{font-size:13.5px;color:var(--ink2);border-top:1px dashed var(--rule);padding-top:8px;margin-top:8px}',
'.gate{max-width:520px;margin:70px auto;border:1px solid var(--ink);background:var(--panel);padding:28px}',
'.gate h2{font-family:var(--disp);text-transform:uppercase;letter-spacing:.05em;margin:0 0 8px}',
'.gate input{width:100%;margin:12px 0}',
'.note{font-family:var(--mono);font-size:11px;color:var(--ink2);letter-spacing:.05em}',
'.empty{border:1px dashed var(--rule);padding:34px;text-align:center;color:var(--ink2)}',
'.lookup{border:1px solid var(--rule);background:var(--panel);padding:14px;margin-top:22px}',
'.lookup h4{font-family:var(--disp);text-transform:uppercase;letter-spacing:.05em;margin:0 0 8px;font-size:16px}',
'#lookout{font-family:var(--mono);font-size:12.5px;white-space:pre-wrap;margin-top:10px}',
'@media(prefers-reduced-motion:no-preference){.card{transition:outline-color .15s}}',
'</style></head><body>',

'<header><div><h1>Storm Opportunity Radar</h1>',
'<div class="sub" id="status">Awaiting access key</div></div>',
'<div class="bar" style="margin:0"><select id="days">',
'<option value="7">Last 7 days</option><option value="14">Last 14 days</option>',
'<option value="30" selected>Last 30 days</option><option value="45">Last 45 days</option>',
'</select><select id="minscore"><option value="0">All swaths</option>',
'<option value="40">Score 40+</option><option value="60" selected>Score 60+</option>',
'<option value="80">Score 80+</option></select>',
'<button id="reload">Refresh</button>',
'<button class="ghost" id="signout">Sign out</button></div></header>',

'<div id="gate" class="gate" style="display:none">',
'<h2>Enter your access key</h2>',
'<p>Your key was issued with your territory license. It looks like <code>sor_…</code>.</p>',
'<input type="text" id="keyin" placeholder="sor_xxxxxxxxxxxx" autocomplete="off">',
'<button id="keygo">Open radar</button>',
'<p class="note" style="margin-top:14px">The key stays on this device.</p></div>',

'<div class="wrap" id="app" style="display:none">',
'<div class="ramp"><div class="ramp-head"><span>Opportunity scale</span><span id="rampcount">0 swaths</span></div>',
'<div class="ramp-bar" id="ramp">',
'<div class="ramp-seg" style="left:0;width:40%;background:#4E9A51">Low priority</div>',
'<div class="ramp-seg" style="left:40%;width:20%;background:#E08A2E">Monitor</div>',
'<div class="ramp-seg" style="left:60%;width:20%;background:#C4453C">Canvass</div>',
'<div class="ramp-seg" style="left:80%;width:20%;background:#B15FB5">Deploy crews</div>',
'</div></div>',

'<div class="grid"><div><div id="map"></div>',
'<div class="lookup"><h4>Verify one address</h4>',
'<p style="margin:0 0 8px;font-size:13.5px">Type a street address, city or ZIP to pull the modelled hail history for that exact point. Use it at the door.</p>',
'<div class="bar" style="margin:0"><input type="text" id="addr" placeholder="1420 Grand Ave, Des Moines IA" style="flex:1;min-width:230px">',
'<button id="lookgo">Check</button></div><div id="lookout"></div></div></div>',

'<div><div class="bar"><button class="ghost" id="csv1">Download swaths CSV</button>',
'<button class="ghost" id="csv2">Download raw reports CSV</button>',
'<button class="ghost" id="geo">Download GeoJSON</button></div>',
'<div id="list"></div></div></div></div>',

'<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>',
'<script>',
'var KEY = localStorage.getItem("sor_key") || "";',
'var map, layer, swaths = [], marks = {};',
'var COLOR = {deploy:"#B15FB5", canvass:"#C4453C", monitor:"#E08A2E", low:"#4E9A51"};',
'function el(id){return document.getElementById(id);}',
'function show(){ el("gate").style.display = KEY ? "none" : "block";',
'  el("app").style.display = KEY ? "block" : "none"; }',
'function api(p){ return fetch(p + (p.indexOf("?")>-1?"&":"?") + "key=" + encodeURIComponent(KEY)); }',
'function fmtDate(iso){ var d = new Date(iso); return d.toLocaleDateString(undefined,{month:"short",day:"numeric"}) + " " + d.toLocaleTimeString(undefined,{hour:"numeric",minute:"2-digit"}); }',
'function initMap(){ if(map) return;',
'  map = L.map("map",{scrollWheelZoom:false}).setView([41.58,-93.62],7);',
'  L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png",',
'    {attribution:"&copy; OpenStreetMap, &copy; CARTO", maxZoom:18}).addTo(map);',
'  layer = L.layerGroup().addTo(map); }',
'function draw(){',
'  initMap(); layer.clearLayers(); marks = {};',
'  var bounds = [];',
'  swaths.forEach(function(s){',
'    if(!s.geometry) return;',
'    var ring = s.geometry.coordinates[0].map(function(c){ return [c[1], c[0]]; });',
'    var poly = L.polygon(ring, {color:"#14211F", weight:1.2, fillColor:COLOR[s.tier], fillOpacity:0.42});',
'    poly.bindPopup("<b>" + s.tier_label + " &middot; " + s.score + "/100</b><br>Hail to " + s.max_hail_in.toFixed(2) + " in<br>" + s.report_count + " reports &middot; " + s.area_sq_mi + " sq mi<br>" + s.places.slice(0,4).join(", "));',
'    poly.on("click", function(){ highlight(s.id); });',
'    poly.addTo(layer); marks[s.id] = poly; bounds = bounds.concat(ring);',
'  });',
'  if(bounds.length) map.fitBounds(bounds, {padding:[24,24]});',
'  var ramp = el("ramp");',
'  Array.prototype.slice.call(ramp.querySelectorAll(".tick")).forEach(function(t){ t.remove(); });',
'  swaths.forEach(function(s){ var t = document.createElement("div"); t.className = "tick";',
'    t.style.left = Math.min(99, s.score) + "%"; t.title = s.score + " / 100"; ramp.appendChild(t); });',
'  el("rampcount").textContent = swaths.length + " swath" + (swaths.length===1?"":"s");',
'  var out = swaths.map(function(s){',
'    return "<div class=\\"card " + s.tier + "\\" id=\\"c_" + s.id + "\\" onclick=\\"highlight(\'" + s.id + "\')\\">" +',
'      "<div class=\\"score\\">" + s.score + "</div>" +',
'      "<h3>" + s.tier_label + "</h3>" +',
'      "<div class=\\"meta\\">" + (s.territory_name||"") + " &middot; " + fmtDate(s.started_iso) + " &rarr; " + fmtDate(s.ended_iso) + "</div>" +',
'      "<div class=\\"stats\\">" +',
'        "<div><b>" + s.max_hail_in.toFixed(2) + "\\"</b><span>Max hail</span></div>" +',
'        "<div><b>" + (s.max_wind_mph ? Math.round(s.max_wind_mph) + " mph" : "&mdash;") + "</b><span>Max gust</span></div>" +',
'        "<div><b>" + s.report_count + "</b><span>Reports</span></div>" +',
'        "<div><b>" + s.area_sq_mi + "</b><span>Sq mi</span></div>" +',
'      "</div>" +',
'      "<div class=\\"places\\">" + (s.places.length ? s.places.slice(0,10).join(" &middot; ") : "No named places in the report set") + "</div>" +',
'    "</div>";',
'  }).join("");',
'  el("list").innerHTML = out || "<div class=\\"empty\\">No swaths in this window. Widen the date range or lower the score filter.</div>";',
'}',
'function highlight(id){',
'  Array.prototype.slice.call(document.querySelectorAll(".card")).forEach(function(c){ c.classList.remove("on"); });',
'  var c = el("c_" + id); if(c){ c.classList.add("on"); c.scrollIntoView({block:"nearest", behavior:"smooth"}); }',
'  var p = marks[id]; if(p){ map.fitBounds(p.getBounds(), {padding:[40,40]}); p.openPopup(); }',
'}',
'window.highlight = highlight;',
'function load(){',
'  if(!KEY) return;',
'  var d = el("days").value, m = el("minscore").value;',
'  el("status").textContent = "Loading\\u2026";',
'  api("/api/v1/me").then(function(r){ return r.json(); }).then(function(me){',
'    if(!me.ok){ KEY=""; localStorage.removeItem("sor_key"); show(); return; }',
'    var terr = me.territories.map(function(t){ return t.name; }).join(" / ");',
'    return api("/api/v1/swaths?days=" + d + "&min_score=" + m).then(function(r){ return r.json(); })',
'      .then(function(j){ swaths = j.swaths || []; draw();',
'        el("status").textContent = me.company + " \\u2014 " + terr + " \\u2014 updated " + new Date().toLocaleTimeString(); });',
'  }).catch(function(e){ el("status").textContent = "Could not load: " + e.message; });',
'}',
'el("keygo").onclick = function(){ var v = el("keyin").value.trim(); if(!v) return;',
'  KEY = v; localStorage.setItem("sor_key", v); show(); load(); };',
'el("keyin").addEventListener("keydown", function(e){ if(e.key === "Enter") el("keygo").click(); });',
'el("signout").onclick = function(){ KEY=""; localStorage.removeItem("sor_key"); show(); };',
'el("reload").onclick = load;',
'el("days").onchange = load;',
'el("minscore").onchange = load;',
'function dl(path){ var d = el("days").value, m = el("minscore").value;',
'  window.location = path + "?days=" + d + "&min_score=" + m + "&key=" + encodeURIComponent(KEY); }',
'el("csv1").onclick = function(){ dl("/api/v1/swaths.csv"); };',
'el("csv2").onclick = function(){ dl("/api/v1/reports.csv"); };',
'el("geo").onclick = function(){ dl("/api/v1/swaths.geojson"); };',
'el("lookgo").onclick = function(){',
'  var a = el("addr").value.trim(); if(!a) return;',
'  el("lookout").textContent = "Checking\\u2026";',
'  api("/api/v1/lookup?address=" + encodeURIComponent(a)).then(function(r){ return r.json(); }).then(function(j){',
'    if(!j.ok){ el("lookout").textContent = j.error; return; }',
'    var lines = [j.location.name, "Largest modelled hail: " + j.max_hail_in.toFixed(2) + " in",',
'      j.damage_likely ? "SHINGLE DAMAGE LIKELY \\u2014 worth an inspection" : "Below the 1.00 in damage threshold"];',
'    j.events.slice(0,8).forEach(function(e){ lines.push("  " + e.time + "   " + e.hail_in.toFixed(2) + " in"); });',
'    lines.push(""); lines.push(j.note);',
'    el("lookout").textContent = lines.join("\\n");',
'  }); };',
'el("addr").addEventListener("keydown", function(e){ if(e.key === "Enter") el("lookgo").click(); });',
'show(); load();',
'</script></body></html>'
  ].join("\n");
}

/* ===================== embeddable widget (WordPress) ================ */

function embedHtml(territory, swaths) {
  if (!territory) {
    return '<!doctype html><meta charset="utf-8"><body style="font:15px system-ui;padding:24px;color:#53635D">' +
      'This storm feed is not active. Check the territory name in the embed address.</body>';
  }

  const worst = swaths[0];
  const rows = swaths.slice(0, 6).map((s) => {
    const when = new Date(s.ended_ts * 1000).toLocaleDateString("en-US", {
      month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
    });
    return [
      '<li class="ev ' + s.tier + '">',
      '<div class="when">' + esc(when) + '</div>',
      '<div class="what"><b>' + s.max_hail_in.toFixed(2) + '&Prime; hail</b>',
      s.max_wind_mph ? ' &middot; gusts to ' + Math.round(s.max_wind_mph) + ' mph' : '',
      '<div class="where">' + esc(s.places.slice(0, 5).join(" &middot; ") || "Multiple locations") + '</div></div>',
      '</li>',
    ].join("");
  }).join("");

  return [
'<!doctype html><html lang="en"><head><meta charset="utf-8">',
'<meta name="viewport" content="width=device-width,initial-scale=1">',
'<title>Storm damage check &mdash; ' + esc(territory.name) + '</title>',
'<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@500&family=IBM+Plex+Sans+Condensed:wght@700&family=IBM+Plex+Sans:wght@400;600&display=swap" rel="stylesheet">',
'<style>',
':root{--chart:#E7EBE4;--panel:#F5F7F2;--ink:#14211F;--ink2:#53635D;--rule:#C3CCC4;--signal:#1F4E5F;',
'--deploy:#B15FB5;--canvass:#C4453C;--monitor:#E08A2E;--low:#4E9A51}',
'*{box-sizing:border-box}',
'body{margin:0;background:var(--chart);color:var(--ink);font-family:"IBM Plex Sans",system-ui,sans-serif;font-size:15px;line-height:1.5}',
'.box{border:1px solid var(--ink);background:var(--panel);max-width:640px;margin:0 auto}',
'.hd{border-bottom:2px solid var(--ink);padding:14px 16px}',
'.hd h2{font-family:"IBM Plex Sans Condensed",sans-serif;text-transform:uppercase;letter-spacing:.05em;margin:0;font-size:22px}',
'.hd .sub{font-family:"IBM Plex Mono",monospace;font-size:10.5px;letter-spacing:.13em;text-transform:uppercase;color:var(--ink2);margin-top:4px}',
'.lede{padding:14px 16px;border-bottom:1px dashed var(--rule)}',
'.lede b{font-size:17px}',
'ul{list-style:none;margin:0;padding:0}',
'.ev{display:flex;gap:12px;padding:11px 16px;border-bottom:1px dashed var(--rule);border-left:6px solid var(--rule)}',
'.ev.deploy{border-left-color:var(--deploy)}.ev.canvass{border-left-color:var(--canvass)}',
'.ev.monitor{border-left-color:var(--monitor)}.ev.low{border-left-color:var(--low)}',
'.when{font-family:"IBM Plex Mono",monospace;font-size:12px;color:var(--ink2);min-width:88px;padding-top:2px}',
'.where{color:var(--ink2);font-size:13px;margin-top:2px}',
'form{padding:16px;background:var(--chart);border-top:2px solid var(--ink)}',
'form h3{font-family:"IBM Plex Sans Condensed",sans-serif;text-transform:uppercase;letter-spacing:.05em;margin:0 0 4px;font-size:17px}',
'input{width:100%;padding:10px;border:1px solid var(--rule);background:#fff;margin-top:8px;font:inherit;color:var(--ink)}',
'button{margin-top:10px;width:100%;background:var(--signal);color:#fff;border:none;padding:12px;font:inherit;font-weight:600;cursor:pointer}',
'button:hover{filter:brightness(1.12)}',
'.fine{font-family:"IBM Plex Mono",monospace;font-size:10px;letter-spacing:.06em;color:var(--ink2);padding:10px 16px;text-transform:uppercase}',
'.done{padding:26px 16px;text-align:center}',
'.empty{padding:26px 16px;color:var(--ink2)}',
'</style></head><body>',
'<div class="box">',
'<div class="hd"><h2>Storm damage check</h2>',
'<div class="sub">' + esc(territory.name) + ' &middot; confirmed hail &amp; wind, last 45 days</div></div>',

(worst
  ? '<div class="lede"><b>' + worst.max_hail_in.toFixed(2) + '&Prime; hail was confirmed near ' +
    esc(worst.places[0] || territory.name) + '.</b> Anything at or above 1.00&Prime; is enough to bruise asphalt shingles, ' +
    'and that damage usually is not visible from the ground.</div>'
  : '<div class="lede"><b>No severe hail or wind reports on file in the last 45 days.</b> ' +
    'This page updates automatically as new National Weather Service reports come in.</div>'),

(rows ? '<ul>' + rows + '</ul>' : '<div class="empty">Nothing to report right now &mdash; check back after the next storm.</div>'),

'<form id="f" onsubmit="return false">',
'<h3>Was your street in it?</h3>',
'<p style="margin:0;font-size:13.5px;color:var(--ink2)">Send your address and we will check it against the storm track and call you back.</p>',
'<input name="address" placeholder="Street address" required>',
'<input name="name" placeholder="Your name">',
'<input name="phone" placeholder="Phone">',
'<input name="email" type="email" placeholder="Email">',
'<button id="go">Check my address</button>',
'</form>',
'<div class="fine">Source: National Weather Service local storm reports via Vaisala Xweather. Informational only.</div>',
'</div>',
'<script>',
'function sendHeight(){ try{ parent.postMessage({stormRadarHeight: document.body.scrollHeight}, "*"); }catch(e){} }',
'window.addEventListener("load", sendHeight);',
'new ResizeObserver(sendHeight).observe(document.body);',
'document.getElementById("go").onclick = function(){',
'  var f = document.getElementById("f");',
'  var d = {address:f.address.value, name:f.name.value, phone:f.phone.value, email:f.email.value};',
'  if(!d.phone && !d.email){ alert("Add a phone number or an email so we can reach you."); return; }',
'  fetch(location.pathname, {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(d)})',
'   .then(function(r){ return r.json(); })',
'   .then(function(j){',
'     f.outerHTML = j.ok',
'       ? "<div class=\\"done\\"><h3 style=\\"margin:0 0 6px\\">Got it.</h3><p style=\\"margin:0\\">We will check your address against the storm track and get back to you.</p></div>"',
'       : "<div class=\\"done\\">" + (j.error || "That did not send. Try again.") + "</div>";',
'   });',
'};',
'</script></body></html>'
  ].join("\n");
}

/* Exported for the offline test harness in test/logic.test.mjs.
   Cloudflare ignores extra named exports; safe to leave in place. */
export { clusterReports, buildSwath, scoreSwath, tierFor, convexHull, ringAreaSqMi, haversineMi, normalizeReport, CONFIG };
