-- Starter territories. Edit, delete, or add rows before running.
-- Run with: npx wrangler d1 execute storm-radar --remote --file=./seed-territories.sql
--
-- radius_mi is the circle the radar watches around the center point.
-- price_monthly is your list price for that territory (used in reporting only).

INSERT OR IGNORE INTO territories
  (name, slug, center_lat, center_lon, radius_mi, state, price_monthly, active, created_at)
VALUES
  ('Des Moines Metro',    'des-moines-metro',    41.5868,  -93.6250, 75, 'IA',  900, 1, strftime('%s','now')),
  ('Dallas-Fort Worth',   'dallas-fort-worth',   32.7767,  -96.7970, 70, 'TX', 1500, 1, strftime('%s','now')),
  ('Long Island',         'long-island',         40.7891,  -73.1350, 45, 'NY', 1200, 1, strftime('%s','now')),
  ('Oklahoma City Metro', 'oklahoma-city-metro', 35.4676,  -97.5164, 65, 'OK', 1200, 1, strftime('%s','now')),
  ('Denver Front Range',  'denver-front-range',  39.7392, -104.9903, 70, 'CO', 1500, 1, strftime('%s','now'));
