# Storm Opportunity Radar

A territory-licensed storm damage intelligence product. It pulls confirmed hail
and wind reports from Vaisala Xweather every 30 minutes, clusters them into
damage corridors, scores each corridor for sales urgency, and serves them to
licensed contractors through a dashboard, a CSV/GeoJSON export, and an API.

One deployment serves every territory you sell. Adding a market is one command,
not a new build.

**Setup instructions are in `SETUP.md`. Start there.**

---

## What it actually produces

Three things, in descending order of what a roofer will pay for:

1. **Swaths** — polygons covering where damaging hail or wind was confirmed, with
   an opportunity score, max stone size, footprint in square miles, and the list
   of towns inside. This is the canvassing map.
2. **Raw reports** — every underlying NWS local storm report with coordinates,
   stone size, timestamp, and the spotter's comment. This is what a sales manager
   uses to argue with an adjuster.
3. **Address verification** — type one address, get the modelled hourly hail
   history for that exact point. This is the tool a rep uses standing on a
   driveway.

Plus a free public widget for the contractor's own website that shows recent
confirmed hail nearby and collects homeowner addresses. That widget is how you
prove value before anyone pays you.

---

## How the scoring works

Every swath gets an **opportunity score** from 0 to 100 and one of four actions.

| Score | Action | What it means |
|---|---|---|
| 80–100 | **Deploy crews** | Large stones over a wide footprint, very recent |
| 60–79 | **Canvass now** | Real damage confirmed, worth doors this week |
| 40–59 | **Monitor** | Marginal or aging; worth a mailer, not a crew |
| 0–39 | **Low priority** | Below the damage threshold or stale |

The score blends four components (weights in `CONFIG` at the top of
`src/worker.js`, change them freely):

- **Severity, 45%** — driven by hail size on a ramp from 1.00″ to 2.50″.
  1.00″ is the NWS severe criterion and roughly where asphalt shingle bruising
  starts. Wind counts on the same ramp at 70% weight, from 58 mph to 90 mph.
- **Density, 20%** — how many independent reports fell inside the cluster.
  Twenty-five reports maxes it out. Density is the best available proxy for
  "this was a wide, sustained core" rather than one big stone.
- **Footprint, 15%** — corridor area, maxing at 400 sq mi. Bigger footprint,
  more addresses.
- **Recency, 20%** — linear decay over 21 days. Insurance claim windows run much
  longer, but the sales window where a homeowner is still thinking about it does not.

### How swaths get built

Reports join the same swath if they are within **12 miles** and **3 hours** of
each other (transitively — a chain of nearby reports forms one long corridor).
The polygon is then built by tracing the storm's path in time order, offsetting
**2.5 miles** to each side, and unioning that corridor with the padded hull of
the reports.

Corridor geometry matters here. Hail swaths are long, narrow tracks, not blobs —
an early version of this code drew a convex hull, which collapsed a 44-mile
linear track into a 20 sq mi circle. The corridor approach reproduces the shape
these storms actually take.

The result is a convex polygon, which is slightly generous on strongly curved
tracks. That is the conventional bias in this category and the safe direction to
err for canvassing.

---

## API reference

All licensee endpoints take the key as `X-API-Key:` header, `?key=` query param,
or `Authorization: Bearer`. All accept `?days=` (default 30) and `?min_score=`
(default 0).

| Endpoint | Returns |
|---|---|
| `GET /api/v1/me` | The licensee's name and licensed territories |
| `GET /api/v1/swaths` | Scored swaths as JSON |
| `GET /api/v1/swaths.geojson` | Same, as a FeatureCollection — drops straight into Google Earth, QGIS, Mapbox, or a list vendor's upload form |
| `GET /api/v1/swaths.csv` | Same, as a spreadsheet |
| `GET /api/v1/reports` | Underlying NWS reports as JSON |
| `GET /api/v1/reports.csv` | Same, as a spreadsheet with lat/lon |
| `GET /api/v1/lookup?address=...` | Modelled hail history for one point |

Admin endpoints take `X-Admin-Key:` or `?admin_key=`:

| Endpoint | Purpose |
|---|---|
| `GET/POST /admin/territories` | List or create a market |
| `GET/POST /admin/licensees` | List clients, or create one and mint its key |
| `GET/POST /admin/keys` | List keys, or mint another for an existing client |
| `POST /admin/revoke` | Kill a key immediately |
| `POST /admin/license` | Grant an existing client another territory |
| `POST /admin/ingest` | Force a refresh now |
| `POST /admin/backfill` | Pull a long history — use once at launch, `{"hours": 720}` |
| `GET /admin/leads` | Homeowner leads captured by the website widget |
| `GET /admin/log` | Every ingest run, with errors |

Public: `GET /dashboard`, `GET /embed/{territory-slug}`, `GET /health`.

---

## What it costs to run

**Cloudflare:** the Workers free plan will run this, but cron plus D1 writes will
push you onto Workers Paid at $5/month fairly quickly. Budget $5.

**Xweather:** the free tier is 15,000 accesses per month. The cron runs 48 times
a day and makes **one** storm-reports call per territory, so:

- 1 territory ≈ 1,440 accesses/month
- **10 territories ≈ 14,400/month — right at the free ceiling**

Two things blow past that. First, more than ~10 territories. Second, the address
lookup: it uses the `/hail/archive` endpoint, which Xweather bills at a **12×
multiplier** and returns only 24 hours per request. The lookup checks up to five
recent storm days, so **one address lookup can cost up to 60 accesses**. Treat
lookups as a premium feature, not something you expose publicly. If you ever put
that on a homeowner-facing page, meter it.

To stretch the free tier: widen the cron to `0 * * * *` (hourly) in
`wrangler.toml`, which cuts ingest cost by half.

---

## Packaging and pricing

The reason this is worth building is that it is a data product, not labor. The
same 30-minute cron serves your first client and your fortieth.

**Exclusivity is the product.** One roofer per territory. That is what justifies
$500–1,500/month for what is, mechanically, a database query. Sell the fact that
their competitor cannot buy it.

Suggested tiers:

| Tier | What they get | Range |
|---|---|---|
| **Single metro, non-exclusive** | Dashboard + CSV export | $500/mo |
| **Single metro, exclusive** | The above, nobody else in that market | $900–1,200/mo |
| **Multi-metro or storm-chaser** | Several territories, API access, address lookups | $1,500+/mo |

Two things to price separately because they cost you real money: address lookups
(the 12× endpoint) and any territory outside your seeded set.

**How to open the conversation.** The website widget is the wedge. Offer to put
the free storm-damage checker on a roofer's site — it captures homeowner
addresses for them at no cost — and let the dashboard be the upsell after they
have seen the data quality. This is a much easier first ask than "buy my feed."

---

## What this does not do, and you should know before you sell it

- **It does not produce street addresses.** It produces polygons and town names.
  A roofer takes the GeoJSON to a list vendor, or uploads it to their own CRM, to
  turn it into addresses. If you want address-level append you need a parcel data
  source, which is a separate purchase. Do not let a prospect believe otherwise —
  that is the one claim that will get you fired.
- **Local storm reports are sparse and human.** Rural counties get reported far
  less than metros. An absence of reports is not an absence of hail. The
  `/lookup` endpoint uses radar-derived modelling and covers that gap for
  specific points, which is exactly why it exists.
- **Report positions are approximate.** NWS reports come in as "2 miles east of
  Ankeny." That is why the corridor gets a 2.5-mile pad rather than being drawn
  tight.
- **The polygon is convex.** On a curved storm track it will include some ground
  that was not hit.
- **Xweather's own terms govern redistribution.** You are reselling access to
  derived analysis. Read Vaisala's terms before you sign a licensee, and put
  attribution on any public-facing display — the widget already carries it.

---

## Running the tests

```
node test/logic.test.mjs   # clustering, geometry, scoring
node test/e2e.test.mjs     # full request cycle against real SQLite
```

The end-to-end suite stands up an in-memory database, stubs the Xweather feed,
and exercises ingest, deduplication, key auth, revocation, every export format,
the embed lead capture, and the cron path. Run it after any change to
`src/worker.js` before deploying.

---

## File map

| File | What it is |
|---|---|
| `src/worker.js` | The entire application — one file, no build step |
| `schema.sql` | Database tables |
| `seed-territories.sql` | Starter markets, edit before running |
| `wrangler.toml` | Cloudflare config — one placeholder to fill |
| `wordpress-embed.html` | Snippet for the contractor's site |
| `SETUP.md` | Click-by-click deployment |
| `test/` | Test suites |
