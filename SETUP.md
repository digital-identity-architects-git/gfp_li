# Setup — Storm Opportunity Radar

Read this top to bottom once, then do it. Total time is about 40 minutes, most of
which is waiting on account signups. You will copy and paste commands; you will
not write any code.

There is exactly **one** place in the project files where you paste something
(the database id in `wrangler.toml`). Everything else — all four keys — gets
typed into the Cloudflare website, never into a file.

---

## What you need before you start

| Thing | Where | Cost |
|---|---|---|
| Cloudflare account | dash.cloudflare.com | Free to start; Workers Paid is $5/mo and you will want it |
| Xweather account | xweather.com | Free tier is 15,000 calls/month, enough to run 3–5 territories |
| Node.js on your computer | nodejs.org — download the LTS installer | Free |

Install Node.js first. It is a normal installer, click through it. You only need
it so the `npx` command works.

---

## Step 1 — Open a terminal in the project folder

Unzip the project. Then:

- **Mac:** right-click the `storm-radar` folder → Services → New Terminal at Folder
- **Windows:** open the `storm-radar` folder, click the address bar, type `cmd`, press Enter

Everything below gets pasted into that window, one line at a time, pressing Enter
after each.

---

## Step 2 — Connect to Cloudflare

```
npx wrangler login
```

A browser window opens. Click **Allow**. Come back to the terminal.

---

## Step 3 — Create the database

```
npx wrangler d1 create storm-radar
```

It prints a block of text containing a line like:

```
database_id = "a1b2c3d4-5e6f-7890-abcd-ef1234567890"
```

**Copy that long id.** Open `wrangler.toml` in any text editor (TextEdit, Notepad,
VS Code — anything). Find the line that says:

```
database_id = "PASTE_YOUR_D1_DATABASE_ID_HERE"
```

Replace `PASTE_YOUR_D1_DATABASE_ID_HERE` with your id, keeping the quote marks.
Save the file. **This is the only paste you make into a project file.**

---

## Step 4 — Build the tables

```
npx wrangler d1 execute storm-radar --remote --file=./schema.sql
```

Then load the starter markets (open `seed-territories.sql` first if you want to
change which cities you cover):

```
npx wrangler d1 execute storm-radar --remote --file=./seed-territories.sql
```

---

## Step 5 — Deploy, then add your keys

```
npx wrangler deploy
```

It prints a URL like `https://storm-radar.yourname.workers.dev`. **Write that
down.** That URL is your product.

Now the keys. Do this part in your browser, not the terminal.

### 5a — Get your Xweather keys

1. Go to **xweather.com** and create a free account.
2. In the dashboard, create an app / API key.
3. You will be shown two values: a **Client ID** and a **Client Secret**.
   Leave that tab open.

### 5b — Invent your admin key

Make up a long random string. Anything unguessable — mash the keyboard, 40
characters, letters and numbers only. Example shape: `k9fmQ2xLp8vRt3wZaB7nDcH5jY1sE4gU6iO0`.

This is the master password for the whole system. Save it in your password
manager. Anyone who has it can create licensees and mint client keys.

### 5c — Type all of it into Cloudflare

1. Go to **dash.cloudflare.com**
2. Left sidebar → **Workers & Pages** → click **storm-radar**
3. **Settings** tab → **Variables and Secrets**
4. Click **Add** four times and create these, choosing type **Secret** for each:

| Name (spell it exactly) | Value |
|---|---|
| `XWEATHER_CLIENT_ID` | your Client ID from 5a |
| `XWEATHER_CLIENT_SECRET` | your Client Secret from 5a |
| `ADMIN_KEY` | the string you invented in 5b |
| `RESEND_API_KEY` | *optional* — skip unless you want email alerts |

5. Click **Deploy** / **Save**.

### 5d — Confirm it worked

Open this in your browser, using your own URL:

```
https://storm-radar.yourname.workers.dev/health
```

You should see `"xweather": true` and `"admin": true`. If either says `false`,
the name is misspelled in step 5c. They are case-sensitive.

---

## Step 6 — Pull in the last 30 days of storms

Back in the terminal. Replace `YOUR-URL` and `YOUR-ADMIN-KEY`:

```
curl -X POST "https://YOUR-URL/admin/backfill" -H "x-admin-key: YOUR-ADMIN-KEY" -H "content-type: application/json" -d "{\"hours\":720}"
```

This takes a minute. It prints how many reports it found in each territory.
From here on, the system refreshes itself every 30 minutes with no input from you.

---

## Step 7 — Create your first client and get their key

```
curl -X POST "https://YOUR-URL/admin/licensees" -H "x-admin-key: YOUR-ADMIN-KEY" -H "content-type: application/json" -d "{\"company\":\"Prairie Roofing\",\"name\":\"Dana Kohl\",\"email\":\"dana@prairieroofing.com\",\"price_monthly\":900,\"territory_ids\":[1]}"
```

It returns an `api_key` starting with `sor_`. **That is what you sell.** Send it
to the client along with your dashboard URL:

```
https://YOUR-URL/dashboard
```

They paste the key into the box on first visit and never think about it again.

To find out which number goes in `territory_ids`, open:
`https://YOUR-URL/admin/territories?admin_key=YOUR-ADMIN-KEY`

---

## Step 8 — Put the free widget on a WordPress site

This is the lead magnet, not the paid product. It shows recent confirmed hail for
one territory and collects homeowner addresses.

In WordPress: edit a page → add a **Custom HTML** block → paste the contents of
`wordpress-embed.html`, changing the URL and the territory slug on the one marked
line. Publish.

Leads land at `https://YOUR-URL/admin/leads?admin_key=YOUR-ADMIN-KEY`.

If your WordPress.com plan strips iframes from Custom HTML blocks, link to
`https://YOUR-URL/embed/des-moines-metro` as a button instead. It is a full page
on its own and works fine unframed.

---

## Adding a territory later

```
curl -X POST "https://YOUR-URL/admin/territories" -H "x-admin-key: YOUR-ADMIN-KEY" -H "content-type: application/json" -d "{\"name\":\"Wichita Metro\",\"state\":\"KS\",\"center_lat\":37.6872,\"center_lon\":-97.3301,\"radius_mi\":60,\"price_monthly\":900}"
```

Get the lat/lon by right-clicking the city on Google Maps and clicking the numbers
at the top of the menu — that copies them in the right order.

---

## If something breaks

| Symptom | Cause | Fix |
|---|---|---|
| `/health` shows `xweather: false` | Secret name misspelled | Redo step 5c, exact spelling |
| Dashboard says "Invalid or missing API key" | Key revoked or typo | Mint a new one at `/admin/keys` |
| No swaths appear | No severe weather yet in that circle | Normal. Run the step 6 backfill and widen the date filter |
| `warn_no_data` in the ingest log | Same as above, quiet period | Normal, not an error |
| Ingest log shows an Xweather error | Free tier quota hit | Reduce territories or upgrade the Xweather plan |

Live log: `https://YOUR-URL/admin/log?admin_key=YOUR-ADMIN-KEY`

---

## Redeploying after a change

```
npx wrangler deploy
```

That is the whole loop. Your data is untouched by deploys.
