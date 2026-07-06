# Kitchen Agent — End-to-End Audit (July 2026)

> **STATUS UPDATE (same day):** All P0 items and most P1 items below have been implemented — Clerk auth on every function, per-account encrypted AI keys (BYO-key model), server-side Instacart with real quantities, the quantity engine, bulk photo scanning, AI receipt vision, PDF cookbook import, voice dictation, planner library modes + exclusions, shared shelf-life table, and the recipe repair tool. See `setup.md` for the new env vars and Clerk/Airtable/Instacart setup. Still open: Vite build migration, Sentry/error tracking, automated tests, billing (P2), and wiring live price sources (optional keys).

**Scope:** full codebase — `index.html` (11,371-line single-file React SPA), 8 Netlify functions, Python automation folder, service worker, setup docs.

**Verdict:** the bones are good — barcode scanning, receipt OCR with an approve/edit flow, a two-phase AI meal planner, a 266-recipe seeded bank, and a real URL importer all exist. But it is not sellable in its current state. There are 4 launch-blocking problems (security/cost-abuse, broken Instacart handoff, wrong shopping-list quantities, no real accounts), several features you described that don't exist yet (bulk photo scanning, PDF import), and ~40% of the backend is orphaned code the UI never calls.

---

## 1. LAUNCH BLOCKERS

### 1.1 Two conflicting AI paths — most features require the *customer* to paste an Anthropic API key
- `index.html` has a browser-side `Claude` object (line ~621) that calls `api.anthropic.com` **directly from the browser** with a key stored in localStorage, using `anthropic-dangerous-direct-browser-access`.
- Gated on this user key: photo item ID, multi-item photo ID, voice pantry updates, in-app recipe parsing (`Claude.parseRecipe`), recipe suggestions, AI price refresh.
- Meanwhile a proper server proxy exists (`netlify/functions/claude.js`) and is used only by the meal planner.
- **Bug:** the "Plan my week" button (line ~2989) is `disabled={!Claude.isEnabled()}` even though meal planning goes through the server proxy — so customers without a personal API key can't even use the feature that would work.
- **Fix:** delete the browser-direct path entirely. Route every AI call through `/.netlify/functions/claude` (extend it with `identify-item`, `identify-items`, `parse-recipe`, `pantry-update`, `suggest` tasks). Your key stays server-side; customers never see an API-key setting.

### 1.2 The Netlify functions are open, unauthenticated proxies — anyone can drain your API key
- All 8 functions: `Access-Control-Allow-Origin: *`, no auth, no rate limiting. Once deployed, anyone on the internet can POST to `/.netlify/functions/claude` and burn your Anthropic credits, or read/write any user's Airtable rows (`listForUser` just takes any `userId` string — spoofable).
- **Fix (required before selling):** real auth (see 1.4) + per-user rate limits + restrict CORS to your domain + payload size caps (base64 images are currently unbounded).

### 1.3 The core promise — "one click, everything in your Instacart cart in correct quantities" — doesn't work
Three separate problems:

**a) Quantities are recipe-counts, not amounts.** The cart builder (line ~5134) does `bucket[ingredient_id] += 1` per recipe that uses the ingredient. "Chicken breast ×3" means 3 recipes use it — not 3 lb, not 1.5 kg. Recipe ingredient strings ("600g chicken breast", "2 tbsp olive oil") are never parsed into quantities, never summed, never converted to purchasable pack sizes. Pantry deduction is binary (any qty > 0 → skip entirely, even if you have 1 egg and need 12).
**Fix:** add an ingredient-quantity parser (parse qty/unit from each recipe line — an AI normalization pass at import time is the robust way), aggregate in a common unit per ingredient, subtract pantry quantities, round up to pack sizes. This is the single highest-value fix in the app.

**b) The Instacart call happens in the browser and can't work.** `Instacart.createRecipeLink` (line ~469) calls `connect.instacart.com/idp/v1/products/recipe` from the client with a user-pasted key — blocked by CORS, and exposes the key. It then "falls back" to a search URL that concatenates *all item names into one search query* (`instacart.com/store/aldi/search/chicken%20milk%20eggs%20bread...`) — which returns garbage.
**Fix:** move the IDP `products/recipe` call server-side (new `instacart.js` function, `INSTACART_API_KEY` env var). That API is exactly your "one click → pre-filled shoppable page" feature and it officially supports quantities + units per ingredient. Apply for an Instacart Developer Platform account now — approval is the long pole.

**c) `composio.js` is dead code.** The frontend never calls `/.netlify/functions/composio` (grep confirms zero references). Either wire it as the fallback or delete it. Direct IDP (b) is the better primary path.

### 1.4 There are no real accounts
- "Sign in" (`PantryEmailGate`, line ~6883) is typing any email into localStorage. No verification, no sessions, nothing prevents user A from claiming user B's userId in the Airtable sync.
- All primary state is localStorage (5–10MB cap, silently wiped by iOS Safari after 7 days of non-use for non-installed sites) with best-effort Airtable sync.
- **Fix:** add a real auth provider (Netlify Identity, Clerk, or Supabase Auth — Supabase would also replace Airtable and localStorage as the primary store, which is the right long-term call for a paid product). Every function verifies the session token and derives userId server-side.

---

## 2. FEATURES YOU DESCRIBED THAT DON'T EXIST YET

| Feature | Status |
|---|---|
| **Bulk photo capture → bulk edit/approve page** | Missing. `ScanItem` is one item at a time. `Claude.identifyItems` (multi-item in one photo) exists but no UI uses it. `netlify/functions/pantry.js` (batch of 10, Haiku→Sonnet fallback) is fully built and **never called by the frontend**. setup.md advertises "Scan Item → Batch Mode" — it does not exist. Build: multi-select camera input → grid of thumbnails → parallel scan via `pantry.js` → editable review table → "Add all". |
| **PDF recipe-book import** | Missing entirely — zero references to PDF in the app. The seeded "Jalal's Cookbook" recipes were clearly extracted offline (and show OCR damage — see 3.4). Build: pdf.js in browser (or server function) → page images/text → chunked Claude extraction → review screen → save to bank. |
| **Voice recipe creation** | Partial. `SpeechRecognition` is wired for *pantry updates* ("I used two eggs") but not for dictating a recipe into the builder. Web Speech API is Chrome-centric; degrade gracefully on iOS Safari. |
| **Walmart / Publix carts + pickup scheduling (v2)** | Correctly deferred. Walmart deep-link `cart/add-to-cart?items=SKU|qty` requires SKUs you don't have; it always falls back to search. The Playwright automation folder (`automation/`) is never referenced by the UI (no localhost/8765 calls) — it's a local-only demo, not a product feature. Recommend cutting it from v1 entirely; for v1, Publix/Kroger/Aldi are all reachable *through* the Instacart shoppable page anyway. |

---

## 3. FEATURE-BY-FEATURE FINDINGS

### 3.1 Barcode scanner — GOOD, minor gaps
ZXing (works on iOS Safari), torch toggle, haptics, image-upload fallback, manual entry, learned-barcode cache, Open Food Facts lookup with 30-day cache. This is the strongest scanning path.
- OFF misses many US items → the not-found fallback form is decent, but add UPCItemDB or Claude-vision-on-the-package as a second lookup before dropping to manual.
- Ingredient matching after lookup is naive substring (`name.includes(i.name)`) — mismatches like "chicken broth" → "chicken". Use the same canonical-matching prompt the photo path uses.
- `expDays` default 14 regardless of category (canned = 2 years). Wire the OFF category into a shelf-life table (one exists conceptually in `pantry.js`'s prompt but nowhere shared).

### 3.2 Photo item ID — good pipeline, wrong plumbing
Claude vision prompt is solid (name/brand/category/is_food/unit/expiry/confidence, canonical-name matching, image resize to 1600px before send). Problems: runs on the customer's key (1.1); Tesseract fallback for label OCR is weak and produces junk names; single-item only (2).

### 3.3 Receipt scan — right UX, weak engine
The flow you wanted exists: photo → items pop up → edit/approve → pantry + learned prices + order history. But:
- **Tesseract-only.** Real-world receipt photos (crumpled, thermal, low light) will parse badly. Claude vision should be the primary engine (send the image to the `claude` function with a receipt-extraction prompt); keep Tesseract as offline fallback. This is a ~1-day change with a big quality jump.
- Every receipt item gets `expires_at = +14 days` — produce vs. canned should differ (shared shelf-life table again).
- Store detection regex is fine; abbreviation expansion ("GV WHL MLK" → "Great Value Whole Milk") only happens implicitly — Claude extraction would fix this too.

### 3.4 Recipe bank / builder / import
- ~266 seeded recipes with macros, meal_types, tags, canonical_ingredients — real substance. But seeded data has OCR damage (e.g. "3-4 Low Calorie Tortilla Wraps **Breast, cut into strips**" — column-merge artifacts from the cookbook extraction). Run a one-time Claude cleanup pass over the seed data.
- **Two competing URL importers:** `netlify/functions/import.js` (fetches page, JSON-LD/YouTube/Instagram extraction — good) *and* browser-side `Claude.parseRecipe({url})` which just asks Claude to *recall the URL from training* — that hallucinates recipes. Kill the browser path; use `import.js` everywhere.
- `import.js` gaps: YouTube extraction depends on an unofficial internal API + hardcoded public key (breaks whenever Google changes it — add graceful degradation to page-fetch); Instagram fetch usually gets a login wall (accept caption-only); TikTok unsupported; no request-origin restriction.
- The builder itself (manual create/edit) is serviceable; "ultra strong" needs: ingredient-line structured editing (qty/unit/item as fields, not free text — required by 1.3a anyway), photo-of-cookbook-page import (parseRecipe with file works, keep), servings rescaling, duplicate detection.

### 3.5 AI meal planner — best-architected feature, needs consolidation
Two-phase (Haiku skeleton → parallel Sonnet day-detail) with budget, dietary restrictions, household allergies, equipment, per-meal time cap, meal-prep lanes, leftover reuse, expiring-first logic, per-day fallback synthesis. Genuinely good.
- Doesn't draw from the 266-recipe bank — it invents meals from scratch. A "smart planner" should compose primarily from the bank (+ user recipes) and only invent when asked. Add a mode: bank-only / mix / freeform.
- Editability: swap exists; add lock-a-day, regenerate-one-slot, drag between days, and persistent per-recipe exclusions ("never show me X again") — the "editable features to edit what recipes are offered" you asked for.
- AI-generated meals produce `ingredients_to_buy` with per-item costs but no units half the time — same quantity-normalization pass as 1.3a fixes this.
- `state.plan` day-slot values assume recipe IDs; Claude-plan meals become synthetic recipes (`recipeFromClaudeMeal_`) with `canonical_ingredients: []` — so planned AI meals contribute *nothing* to the shopping list bucket except via extras. Verify this path end-to-end; it looks like AI-planned weeks under-populate the list.

### 3.6 Prices
- `prices.js` is a nice pluggable layer (Kroger API/Walmart/SerpAPI/Browserless/Apify) but every source needs keys you haven't wired; Browserless regex-scrape (`first $ amount on the page`) is unreliable — treat as experimental.
- Browser-side `Claude.refreshPrices` asks the model to guess 2026 prices from training — fine as a seed, must be labeled "estimate".
- Receipt-learned pricing is a clever real signal — keep it, it compounds.

### 3.7 Orphaned / dead code to reconcile
`netlify/functions/pantry.js` (never called; also uses old model IDs `claude-3-5-haiku-20241022` / `claude-3-5-sonnet-20241022` — update when wiring the bulk scanner), `composio.js` (never called), `notifications-batch.js` (never called), entire `automation/` folder (unreferenced by UI), `shopping_list.json` (stray). setup.md describes several flows (batch mode, pickup login UI, `start_kitchen_agent.bat`, `.env.example`) that don't exist. Model IDs are set in four different places — centralize in one config.

---

## 4. ROBUSTNESS / PERFORMANCE / PLATFORM

- **1.1MB single index.html, 14 `text/babel` blocks compiled by Babel-standalone in the browser, Tailwind CDN JIT.** Multi-second parse on mid-range phones, no code splitting, no minification. Before selling: move to a real build (Vite + React) — this also fixes the CSP (`unsafe-eval` currently required by Babel), enables tests, and ends the giant-single-file editing hazard.
- **localStorage as primary DB** — cook photos + caches already needed a "storage health" pruning system. Data loss is a matter of time (iOS eviction, private mode, cache clears). Supabase/Postgres per 1.4.
- **PWA:** manifest + SW exist; SW is minimal (no offline caching of the app shell). Notifications are local-only and fire only while the app is open — `push.js`/`web-push` is half-wired (probe exists at line ~10387, but no server-side scheduled trigger; `notifications-batch.js` orphaned). Either finish push (needs a scheduled function + subscription storage) or relabel as in-app reminders.
- **No tests, no error tracking.** Add Sentry (or similar) + a smoke-test suite for the 5 money paths (scan→pantry, receipt→pantry, plan→list, list→Instacart URL, import→recipe) before charging anyone.
- CSP is effectively disabled (`unsafe-inline unsafe-eval https:` everywhere) — tighten after the build-system move.
- `crypto.randomUUID()` requires HTTPS/localhost — fine on Netlify, breaks on plain-HTTP LAN testing.

---

## 5. PRIORITIZED ROADMAP TO SELLABLE V1

**P0 — security & the core loop (do first)**
1. Kill browser-direct Anthropic calls; route all AI through `claude.js` with task routing. Remove the API-key settings UI. Fix the wrongly-disabled "Plan my week" button.
2. Real auth (Supabase recommended: auth + Postgres replaces Airtable/localStorage) + lock down all functions (auth check, CORS to your domain, rate limits, payload caps).
3. Ingredient quantity engine: parse qty/unit at recipe-save time, aggregate cart in real units, subtract pantry quantities, round to pack sizes. Show the reviewable list (already exists) with real amounts.
4. Server-side Instacart IDP integration (`products/recipe` API) → one-click pre-filled shoppable page with quantities. Apply for the IDP account immediately. Delete or demote composio.js and the client-side Instacart key path.

**P1 — the features you're promising**
5. Bulk pantry onboarding: multi-photo capture → wire the existing `pantry.js` batch function (update its model IDs) → bulk edit/approve grid.
6. Receipt scanning on Claude vision (Tesseract as fallback) + category-based shelf-life table shared by barcode/photo/receipt paths (fixes the expiration estimator everywhere).
7. PDF recipe-book import: upload → per-page extraction → review → bank. Clean the damaged seed recipes with the same pipeline.
8. Meal planner: plan-from-recipe-bank mode, per-slot regenerate, day locking, exclusion list. Make AI-planned meals flow into the shopping list correctly (3.5 last bullet).
9. Consolidate recipe import on `import.js`; add voice dictation into the recipe builder.

**P2 — productization**
10. Vite build, code-split, tighten CSP, Sentry, smoke tests.
11. Finish or cut: web push, price sources (wire Kroger API — it's free), Walmart/retailer pickup (defer; Instacart page already covers Publix/Kroger/Aldi selection).
12. Billing (Stripe), onboarding flow, and a usage-metering layer on the Claude function (your COGS is per-AI-call — meter it from day one).

**Effort ballpark:** P0 ≈ 2–3 weeks, P1 ≈ 3–4 weeks, P2 ≈ 2 weeks of focused work. The Instacart IDP approval is the external dependency to start today.
