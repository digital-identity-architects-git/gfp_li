import { clusterReports, buildSwath, scoreSwath, tierFor, ringAreaSqMi, haversineMi, normalizeReport } from "../src/worker.js";

const now = Math.floor(Date.now()/1000);
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? (pass++, console.log("  PASS  " + name)) : (fail++, console.log("  FAIL  " + name)); };

// distance sanity: Des Moines -> Ankeny is roughly 10 mi
ok("haversine ~10mi DSM->Ankeny", Math.abs(haversineMi(41.5868,-93.6250, 41.7318,-93.6001) - 10) < 2.5);

// Build a fake Des Moines hail swath: 14 reports along a NE-moving line, plus a far-away outlier
const line = [];
for (let i = 0; i < 14; i++) {
  line.push({
    id: "r"+i, territory_id: 1, cat: "hail", type: "hail",
    ts: now - 3600*6 + i*420,
    lat: 41.50 + i*0.035, lon: -93.85 + i*0.045,
    hail_in: 0.75 + i*0.11, wind_mph: 0,
    place: "des moines", county: "polk", state: "IA",
  });
}
const outlier = { id:"rz", territory_id:1, cat:"hail", ts: now - 3600*6, lat: 43.9, lon: -91.0, hail_in: 1.2, wind_mph:0, place:"decorah", county:"winneshiek", state:"IA" };

const groups = clusterReports([...line, outlier]);
ok("outlier splits into its own cluster", groups.length === 2);
const main = groups.sort((a,b)=>b.length-a.length)[0];
ok("main cluster keeps all 14 line reports", main.length === 14);

const sw = buildSwath(main, 1);
ok("polygon ring is closed", sw.geojson.includes("Polygon"));
const ring = JSON.parse(sw.geojson).coordinates[0];
ok("ring first point equals last point", ring[0][0] === ring[ring.length-1][0] && ring[0][1] === ring[ring.length-1][1]);
ok("footprint is a plausible swath size (50-2500 sq mi)", sw.area_sq_mi > 50 && sw.area_sq_mi < 2500);
ok("max hail captured", Math.abs(sw.max_hail_in - 2.18) < 0.01);
ok("score lands in deploy/canvass band", sw.score >= 60);
ok("tier matches score", sw.tier === tierFor(sw.score));
ok("places recorded", JSON.parse(sw.places).length >= 1);

// scoring monotonicity
const base = { maxHail: 1.0, maxWind: 0, count: 5, areaSqMi: 50, endedTs: now };
ok("bigger hail scores higher", scoreSwath({...base, maxHail: 2.2}) > scoreSwath(base));
ok("older storms score lower", scoreSwath({...base, endedTs: now - 30*86400}) < scoreSwath(base));
ok("sub-severe hail with no wind is low tier", tierFor(scoreSwath({maxHail:0.5, maxWind:0, count:1, areaSqMi:20, endedTs:now})) === "low" ||
   tierFor(scoreSwath({maxHail:0.5, maxWind:0, count:1, areaSqMi:20, endedTs:now})) === "monitor");
ok("score never exceeds 100", scoreSwath({maxHail:5, maxWind:150, count:999, areaSqMi:99999, endedTs:now}) <= 100);

// normalisation of a real-shaped Xweather payload
const norm = normalizeReport({
  id:"abc", loc:{lat:41.6, long:-93.6},
  report:{ timestamp: now, dateTimeISO:"2026-07-20T18:04:00-05:00", cat:"hail", type:"hail",
           detail:{ text:"1.75", hailIN:"1.75" }, comments:"Golf ball hail", reporter:"public" },
  place:{ name:"urbandale", state:"ia", county:"polk", country:"us" }
}, 3);
ok("hailIN string parsed to number", norm.hail_in === 1.75);
ok("state upper-cased", norm.state === "IA");
ok("territory stamped", norm.territory_id === 3);

// single report still produces a usable circle
const solo = buildSwath([{ id:"s1", territory_id:2, cat:"hail", ts: now, lat:32.77, lon:-96.79, hail_in:2.0, wind_mph:0, place:"dallas", county:"dallas", state:"TX" }], 2);
ok("single-report swath still has area", solo.area_sq_mi > 5);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
