-- Storm Opportunity Radar — D1 schema
-- Run once:  npx wrangler d1 execute storm-radar --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS territories (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  slug          TEXT NOT NULL UNIQUE,
  center_lat    REAL NOT NULL,
  center_lon    REAL NOT NULL,
  radius_mi     REAL NOT NULL DEFAULT 60,
  state         TEXT DEFAULT '',
  price_monthly REAL DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS licensees (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT DEFAULT '',
  company       TEXT NOT NULL,
  email         TEXT DEFAULT '',
  phone         TEXT DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'active',
  plan          TEXT DEFAULT 'territory',
  price_monthly REAL DEFAULT 0,
  created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS licenses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  licensee_id  INTEGER NOT NULL,
  territory_id INTEGER NOT NULL,
  starts_on    INTEGER NOT NULL,
  ends_on      INTEGER,
  active       INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_licenses_licensee ON licenses (licensee_id, active);

CREATE TABLE IF NOT EXISTS api_keys (
  key          TEXT PRIMARY KEY,
  licensee_id  INTEGER NOT NULL,
  label        TEXT DEFAULT '',
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS reports (
  id           TEXT PRIMARY KEY,
  territory_id INTEGER NOT NULL,
  cat          TEXT,
  type         TEXT,
  ts           INTEGER NOT NULL,
  dt_iso       TEXT,
  lat          REAL,
  lon          REAL,
  hail_in      REAL DEFAULT 0,
  wind_mph     REAL DEFAULT 0,
  place        TEXT,
  county       TEXT,
  state        TEXT,
  detail_text  TEXT,
  comments     TEXT,
  reporter     TEXT,
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reports_terr_ts ON reports (territory_id, ts);

CREATE TABLE IF NOT EXISTS swaths (
  id            TEXT PRIMARY KEY,
  territory_id  INTEGER NOT NULL,
  started_ts    INTEGER NOT NULL,
  ended_ts      INTEGER NOT NULL,
  max_hail_in   REAL DEFAULT 0,
  max_wind_mph  REAL DEFAULT 0,
  report_count  INTEGER DEFAULT 0,
  area_sq_mi    REAL DEFAULT 0,
  score         INTEGER DEFAULT 0,
  tier          TEXT DEFAULT 'low',
  centroid_lat  REAL,
  centroid_lon  REAL,
  geojson       TEXT,
  places        TEXT,
  counties      TEXT,
  report_ids    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_swaths_terr_end ON swaths (territory_id, ended_ts);
CREATE INDEX IF NOT EXISTS idx_swaths_score ON swaths (score);

CREATE TABLE IF NOT EXISTS alerts (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  swath_id TEXT,
  email    TEXT,
  sent_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS embed_leads (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  territory_id INTEGER,
  name         TEXT,
  email        TEXT,
  phone        TEXT,
  address      TEXT,
  note         TEXT,
  created_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at       INTEGER NOT NULL,
  territory_id INTEGER,
  fetched      INTEGER DEFAULT 0,
  saved        INTEGER DEFAULT 0,
  swaths       INTEGER DEFAULT 0,
  error        TEXT
);
