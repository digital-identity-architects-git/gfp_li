/* End-to-end test: real SQLite standing in for D1, stubbed Xweather feed.
   Run with:  node test/e2e.test.mjs                                       */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

let pass = 0, fail = 0;
const ok = (n, c) => { c ? (pass++, console.log("  PASS  " + n)) : (fail++, console.log("  FAIL  " + n)); };

/* ---------- minimal D1 shim ---------- */
const db = new DatabaseSync(":memory:");
const sql = readFileSync(new URL("../schema.sql", import.meta.url), "utf8")
  .split("\n").filter(l => !l.trim().startsWith("--")).join("\n");
for (const stmt of sql.split(";").map(s => s.trim()).filter(Boolean)) db.exec(stmt);

const D1 = {
  prepare(sql) {
    // Real D1: .bind() returns a NEW statement. The shim must do the same,
    // otherwise batched inserts all collapse onto the last row's arguments.
    const make = (args) => ({
      bind: (...a) => make(a),
      async all() { return { results: db.prepare(sql).all(...args) }; },
      async first() { return db.prepare(sql).all(...args)[0] || null; },
      async run() {
        const r = db.prepare(sql).run(...args);
        return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
      },
    });
    return make([]);
  },
  async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
};

/* ---------- stub Xweather ---------- */
const now = Math.floor(Date.now() / 1000);
let xwCalls = 0;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes("data.api.xweather.com/stormreports")) {
    xwCalls++;
    const response = [];
    for (let i = 0; i < 16; i++) {
      response.push({
        id: "lsr_" + i,
        loc: { lat: 41.48 + i * 0.031 + (i % 3) * 0.004, long: -93.92 + i * 0.041 },
        report: {
          timestamp: now - 3600 * 8 + i * 400,
          dateTimeISO: new Date((now - 3600 * 8 + i * 400) * 1000).toISOString(),
          cat: "hail", type: "hail", code: "H",
          detail: { text: String(0.88 + i * 0.09), hailIN: String(0.88 + i * 0.09) },
          comments: "Hail reported by trained spotter", reporter: "trained spotter",
        },
        place: { name: i < 8 ? "west des moines" : "ankeny", state: "ia", county: "polk", country: "us" },
      });
    }
    // one wind-only report far from the hail line
    response.push({
      id: "lsr_wind",
      loc: { lat: 41.05, long: -94.6 },
      report: {
        timestamp: now - 3600 * 8, dateTimeISO: new Date((now - 3600 * 8) * 1000).toISOString(),
        cat: "wind", type: "wind", detail: { text: "72", windSpeedMPH: "72" },
        comments: "Trees down", reporter: "emergency mngr",
      },
      place: { name: "greenfield", state: "ia", county: "adair", country: "us" },
    });
    return new Response(JSON.stringify({ success: true, error: null, response }), {
      headers: { "content-type": "application/json" },
    });
  }
  if (u.includes("data.api.xweather.com/places/")) {
    return new Response(JSON.stringify({
      success: true, response: [{ loc: { lat: 41.6, long: -93.6 }, place: { name: "des moines", state: "ia" } }],
    }), { headers: { "content-type": "application/json" } });
  }
  if (u.includes("data.api.xweather.com/hail/archive")) {
    return new Response(JSON.stringify({
      success: true,
      response: [{ loc: { lat: 41.6, long: -93.6 }, periods: [
        { dateTimeISO: "2026-07-20T18:00:00-05:00", maxSizeIN: 1.85, probSevere: 0.72 },
        { dateTimeISO: "2026-07-20T19:00:00-05:00", maxSizeIN: 0, probSevere: 0 },
      ] }],
    }), { headers: { "content-type": "application/json" } });
  }
  if (u.includes("api.resend.com")) return new Response("{}", { status: 200 });
  throw new Error("unexpected fetch: " + u);
};

const env = {
  DB: D1,
  XWEATHER_CLIENT_ID: "test_id",
  XWEATHER_CLIENT_SECRET: "test_secret",
  ADMIN_KEY: "admin_test_key",
};
const pending = [];
const ctx = { waitUntil: (p) => { pending.push(p); return p; } };
const settle = () => Promise.all(pending.splice(0));
const call = (path, opts = {}) =>
  worker.fetch(new Request("https://radar.example.com" + path, opts), env, ctx);

/* ---------- run ---------- */
console.log("\nEND-TO-END\n");

// 1. health before anything
let r = await call("/health");
let j = await r.json();
ok("health responds", j.ok === true);
ok("health reports xweather keys present", j.keys_configured.xweather === true);

// 2. create a territory
r = await call("/admin/territories", {
  method: "POST",
  headers: { "content-type": "application/json", "x-admin-key": "admin_test_key" },
  body: JSON.stringify({
    name: "Des Moines Metro", state: "IA",
    center_lat: 41.5868, center_lon: -93.625, radius_mi: 75, price_monthly: 900,
  }),
});
j = await r.json();
ok("territory created", j.ok && j.territory.slug === "des-moines-metro");
const territoryId = j.territory.id;

// 3. admin auth actually blocks
r = await call("/admin/territories", { method: "POST", body: "{}" });
ok("admin route rejects missing key", r.status === 401);

// 4. create a licensee, get an API key
r = await call("/admin/licensees", {
  method: "POST",
  headers: { "content-type": "application/json", "x-admin-key": "admin_test_key" },
  body: JSON.stringify({
    company: "Prairie Roofing", name: "Dana Kohl", email: "dana@example.com",
    price_monthly: 900, territory_ids: [territoryId],
  }),
});
j = await r.json();
ok("licensee created with api key", j.ok && /^sor_/.test(j.api_key));
const KEY = j.api_key;

// 5. ingest
r = await call("/admin/ingest", {
  method: "POST",
  headers: { "content-type": "application/json", "x-admin-key": "admin_test_key" },
  body: JSON.stringify({}),
});
j = await r.json();
ok("ingest ran without error", j.ok && !j.ran[0].error);
ok("ingest hit xweather", xwCalls > 0);
ok("reports saved", j.ran[0].saved === 17);
ok("swaths built", j.ran[0].swaths >= 2);

// 6. ingest again — must dedupe, not duplicate
r = await call("/admin/ingest", {
  method: "POST", headers: { "content-type": "application/json", "x-admin-key": "admin_test_key" }, body: "{}",
});
await r.json();
const reportCount = db.prepare("SELECT COUNT(*) AS n FROM reports").get().n;
ok("re-ingest is idempotent (no duplicate reports)", reportCount === 17);

// 7. licensee API
r = await call("/api/v1/me?key=" + KEY);
j = await r.json();
ok("/me returns the licensed territory", j.ok && j.territories[0].name === "Des Moines Metro");

r = await call("/api/v1/swaths?min_score=0&key=" + KEY);
j = await r.json();
ok("/swaths returns data", j.ok && j.count >= 2);
const hailSwath = j.swaths.find((s) => s.max_hail_in > 2);
ok("hail corridor found with 2in+ stones", Boolean(hailSwath));
ok("corridor footprint is realistic", hailSwath.area_sq_mi > 50 && hailSwath.area_sq_mi < 3000);
ok("towns attached to swath", hailSwath.places.length >= 1);
ok("tier label present", Boolean(hailSwath.tier_label));

r = await call("/api/v1/swaths.geojson?min_score=0&key=" + KEY);
j = await r.json();
ok("geojson is a FeatureCollection", j.type === "FeatureCollection" && j.features.length >= 2);
ok("geojson polygons are closed rings", j.features.every((f) => {
  const c = f.geometry.coordinates[0];
  return c[0][0] === c[c.length - 1][0] && c[0][1] === c[c.length - 1][1];
}));

r = await call("/api/v1/swaths.csv?min_score=0&key=" + KEY);
const csv = await r.text();
ok("swath csv has a header row", csv.split("\n")[0].includes("opportunity_score"));
ok("swath csv attaches to a download", (r.headers.get("content-disposition") || "").includes("attachment"));

r = await call("/api/v1/reports.csv?key=" + KEY);
const rcsv = await r.text();
ok("report csv includes coordinates", rcsv.split("\n")[0].includes("latitude"));
ok("report csv has 17 data rows", rcsv.trim().split("\n").length - 1 === 17);

// 8. key security
r = await call("/api/v1/swaths?key=sor_not_a_real_key");
ok("bad key is rejected", r.status === 401);
r = await call("/api/v1/swaths");
ok("missing key is rejected", r.status === 401);

r = await call("/admin/revoke", {
  method: "POST", headers: { "content-type": "application/json", "x-admin-key": "admin_test_key" },
  body: JSON.stringify({ key: KEY }),
});
await r.json();
r = await call("/api/v1/swaths?key=" + KEY);
ok("revoked key stops working immediately", r.status === 401);
// re-issue for the rest of the test
r = await call("/admin/keys", {
  method: "POST", headers: { "content-type": "application/json", "x-admin-key": "admin_test_key" },
  body: JSON.stringify({ licensee_id: 1, label: "reissue" }),
});
const KEY2 = (await r.json()).api_key;

// 9. address lookup
r = await call("/api/v1/lookup?address=1420%20Grand%20Ave%20Des%20Moines&key=" + KEY2);
j = await r.json();
ok("lookup resolves a location", j.ok && j.location.lat === 41.6);
ok("lookup reports max hail", j.max_hail_in === 1.85);
ok("lookup flags shingle damage", j.damage_likely === true);

// 10. dashboard + embed
r = await call("/dashboard");
const dash = await r.text();
ok("dashboard renders html", dash.includes("Storm Opportunity Radar") && dash.includes("leaflet"));

r = await call("/embed/des-moines-metro");
const emb = await r.text();
ok("embed renders for a real territory", emb.includes("Storm damage check"));
ok("embed allows framing from any site", (r.headers.get("content-security-policy") || "").includes("frame-ancestors *"));
ok("embed shows the hail headline", /hail was confirmed near/.test(emb));

r = await call("/embed/not-a-territory");
ok("unknown embed slug fails gracefully", (await r.text()).includes("not active"));

r = await call("/embed/des-moines-metro", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ address: "812 SE 6th St", name: "Ray", phone: "515-555-0134" }),
});
j = await r.json();
ok("embed captures a lead", j.ok === true);

r = await call("/admin/leads?admin_key=admin_test_key");
j = await r.json();
ok("lead lands in the admin list", j.ok && j.leads[0].address === "812 SE 6th St");

r = await call("/embed/des-moines-metro", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ address: "no contact info" }),
});
ok("lead without contact info is refused", (await r.json()).ok !== true);

// 11. cron path
xwCalls = 0;
await worker.scheduled({}, env, ctx);
await settle();
ok("scheduled cron triggers ingest", xwCalls > 0);

r = await call("/admin/log?admin_key=admin_test_key");
j = await r.json();
ok("ingest log records every run", j.ok && j.log.length >= 3);
ok("no errors recorded in the log", j.log.every((row) => !row.error));

console.log("\n" + pass + " passed, " + fail + " failed\n");
process.exit(fail ? 1 : 0);
