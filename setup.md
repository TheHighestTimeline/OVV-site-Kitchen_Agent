# Kitchen Agent — Setup Guide

Everything you need to get the full end-to-end system running.

---

## What you're setting up

| Feature | Where it runs |
|---|---|
| App UI | Netlify (drop the zip) |
| Recipe import, Claude meal plans, pantry vision | Netlify Functions |
| Instacart shoppable list (Composio) | Netlify Function |
| Store pickup automation (Playwright) | Your local PC |
| Auth session storage | Your local PC (`./auth/`) |

---

## Step 1 — Deploy to Netlify

1. Log in at https://app.netlify.com
2. Click **Add new site → Deploy manually**
3. Drag and drop **`launch-versions/netlify-deploy-v6.zip (always use the highest-numbered zip — that's the latest)`** onto the upload area
4. Wait ~30 seconds for the deploy to complete

---

## Step 2 — Add environment variables in Netlify

Go to: **Site → Site settings → Environment variables → Add a variable**

| Variable name | Value | Where to get it |
|---|---|---|
| `ANTHROPIC_API_KEY` | `sk-ant-api03-...` | Already in your `.env` from DataCenter Pulse |
| `COMPOSIO_API_KEY` | `comp_...` | https://app.composio.dev → Settings → API Keys |

After adding both, go to **Deploys → Trigger deploy → Deploy site** to pick them up.

---

## Step 3 — Connect Instacart to Composio

1. Go to https://app.composio.dev
2. Click **Apps** in the left sidebar
3. Search for **Instacart** and click it
4. Click **Connect** → follow the login flow to authorize your Instacart account
5. Once connected, Composio can create shoppable lists on your behalf

That's it for the Composio/Instacart delivery flow. The "Open in Instacart" button in the app will now generate real shoppable list URLs.

---

## Step 4 — Set up the local Python server (for Playwright pickup)

The Playwright pickup automation runs on your PC, not in the cloud.

### 4a. Install Python dependencies

Open a Command Prompt in the `Kitchen Agent App` folder:

```
pip install -r requirements.txt
playwright install chromium
```

### 4b. Create your `.env` file

Copy `.env.example` to `.env` and fill in your API keys:

```
ANTHROPIC_API_KEY=sk-ant-api03-...
COMPOSIO_API_KEY=comp_...
```

### 4c. Start the local server

Double-click **`start_kitchen_agent.bat`**

This starts two servers:
- Port **8000** — serves the local HTML app (for iPhone access)
- Port **8765** — local API for Playwright automation

Keep this window open whenever you want to use pickup mode.

---

## Step 5 — Set up Playwright login (one time per retailer)

You only need to do this once per store. After that, your session is saved.

### In the app (Settings → Pickup Login):
1. Open the Kitchen Agent app (Netlify URL or local)
2. Go to **Settings → Pickup Authentication**
3. Click **"Setup Kroger Login"** (or Walmart, Instacart, etc.)
4. A browser window opens on your PC showing the retailer login page
5. Log in normally with your username and password
6. Come back to the app and click **"I'm logged in"**
7. Your session is saved to `./auth/kroger_state.json`

Next time you use pickup mode, the robot reuses this saved session — no re-login needed.

### Or from the command line:
```
python automation/playwright_robot.py --login --retailer kroger
```

---

## Step 6 — Using the app

### Delivery via Instacart (Composio path)
1. Plan your week in the app
2. Go to **Shopping List**
3. Click **"Open in Instacart"** → a shoppable list URL is created via Composio
4. The link opens in your browser (or Instacart app on mobile)
5. Select Aldi/Kroger/etc., review, and checkout

### Pickup via Playwright
1. Go to **Shopping List → Pickup Mode**
2. Select your retailer (Kroger, Walmart)
3. Click **"Add to Cart (Pickup)"**
4. The local server opens a headed browser, finds each item, and adds it to your cart
5. Review the cart in the browser and complete checkout

### After buying at one store (multi-store split)
1. In **Shopping List**, click **"Mark as Bought at [Store]"**
2. The app calls the cleanup script which removes those items from your Instacart saved list
3. The remaining items are ready for your second store

### Batch pantry scanning
1. Go to **Scan Item → Batch Mode**
2. Upload up to 10 photos of pantry items
3. Claude Haiku scans all of them in parallel (~3-5 seconds total)
4. Low-confidence items automatically re-scan with Claude Sonnet
5. Review and edit the results, then click **"Add all to Pantry"**

---

## Proxy rotation (optional)

If you want to rotate IP addresses for the Playwright robot (to reduce bot-detection risk):

1. Create the file `config/proxies.txt`
2. Add one proxy per line:
   ```
   http://user:pass@proxy1.example.com:8080
   http://user:pass@proxy2.example.com:8080
   ```
3. The robot picks a random proxy for each new browser session

The app works fine without proxies — this is just an optional enhancement.

---

## Environment variables reference

| Variable | Required | Description |
|---|---|---|
| `ANTHROPIC_API_KEY` | Yes | Claude API key for vision, recipes, meal plans |
| `COMPOSIO_API_KEY` | Yes for Instacart | Composio key for shoppable list creation |

Both go in `.env` (local) AND Netlify environment variables (deployed).

---

## Troubleshooting

**"Composio API not configured"** → Add `COMPOSIO_API_KEY` in Netlify environment variables and redeploy.

**"No saved session for kroger"** → Run Step 5 (Pickup Login) first.

**"Playwright not installed"** → Run `pip install playwright && playwright install chromium` in the app folder.

**Local server not reachable from Netlify** → The Playwright local server only works when the app is accessed from your PC. Pickup mode is a local-only feature.

**Bot detection / CAPTCHA on retailer site** → This can happen on first run. Complete the CAPTCHA manually in the browser window. The session will be saved after that and usually won't prompt again.
