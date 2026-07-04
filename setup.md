# Kitchen Agent — Setup Guide (v2, secured)

Everything needed to run the app end-to-end with real accounts, per-user AI keys, and the one-click Instacart handoff.

## Architecture in one paragraph

Static single-file app (`index.html`) on Netlify + 8 Netlify Functions. **Every server function requires a Clerk sign-in.** Each account stores its **own Anthropic API key**, validated once and encrypted (AES-256-GCM) into the Airtable `Users` table — never visible to any browser again. The owner account (`OWNER_EMAIL`) may fall back to the `ANTHROPIC_API_KEY` env var for testing. The Instacart handoff runs server-side with the operator's Instacart Developer Platform key.

---

## Step 1 — Clerk (accounts)

1. Create an application at https://dashboard.clerk.com (enable Email + whatever socials you want).
2. Copy the **Publishable key** → paste it into `index.html` at `KA_CONFIG.CLERK_PUBLISHABLE_KEY` (one spot, near the top, search for `REPLACE_WITH_YOUR_CLERK`).
3. Copy the **Secret key** → Netlify env var `CLERK_SECRET_KEY`.
4. Also set Netlify env var `CLERK_PUBLISHABLE_KEY` (same publishable key — the server derives the JWKS URL from it).

**Your first real account:** just sign up in the app with `tanner@onevibemediagroup.com`. That address is the default `OWNER_EMAIL`, which makes your account the owner (admin `listUsers` + env-key fallback). Override with the `OWNER_EMAIL` env var if needed.

## Step 2 — Airtable (server-side storage)

Base with these tables/fields (Single line text unless noted):

| Table | Fields |
|---|---|
| **Users** | userId, email, name, role, **anthropicKeyEnc (Long text)**, anthropicKeyLast4, createdAt |
| Pantry | userId, itemId, name, ingredient_id, qty (Number), unit, expires_at, added_at, updatedAt |
| Plan | userId, planJson (Long text) |
| Profile | userId, profileJson (Long text) |
| CookedMarks | userId, marksJson (Long text) |
| Orders | userId, orderId, json (Long text), createdAt |
| CustomRecipes | userId, recipeId, name, json (Long text), updatedAt |

Netlify env vars: `AIRTABLE_TOKEN` (PAT scoped to this base, data read/write), `AIRTABLE_BASE_ID`.

## Step 3 — Encryption secret

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
→ Netlify env var `KEY_ENCRYPTION_SECRET`. **Never rotate casually** — rotating invalidates every stored user key (users just re-enter theirs).

## Step 4 — Instacart (one-click cart handoff)

1. Apply for an Instacart Developer Platform account: https://docs.instacart.com/developer_platform_api/ (this is the long pole — apply early).
2. Netlify env var `INSTACART_API_KEY`. Optional: `INSTACART_API_BASE=https://connect.dev.instacart.tools` while using their sandbox.
3. Until approved, the shopping list falls back to a copyable list + storefront link (clearly labeled in-app). Optional interim: `COMPOSIO_API_KEY` (Composio's Instacart wrapper) is used as a second provider automatically.

## Step 5 — AI keys (per account)

Nothing to configure server-side. Each user (including you) pastes their Anthropic key in **Settings → API & prices → Your AI key**. It's validated with a 1-token ping, encrypted, stored on their Users row. For your own testing you can instead set `ANTHROPIC_API_KEY` in Netlify — it works **only for the owner account**.

## Step 6 — Deploy

Drag-and-drop the project folder (or connect the repo) in Netlify. Functions deploy automatically from `netlify/functions`. After changing env vars: **Deploys → Trigger deploy**.

## Optional env vars

| Var | Purpose |
|---|---|
| `OWNER_EMAIL` | Owner account email (default tanner@onevibemediagroup.com) |
| `EXTRA_ORIGIN` | Additional allowed CORS origin (custom domain) |
| `KROGER_CLIENT_ID` / `KROGER_CLIENT_SECRET` / `KROGER_LOCATION_ID` | Free live Kroger prices |
| `SERPAPI_KEY` | Walmart/Google Shopping live prices (paid) |
| `BROWSERLESS_API_KEY` | Experimental rendered-page price scraping |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | Web push (otherwise in-app reminders only) |

## Security model (what protects your key)

- All functions: Clerk JWT verified against your instance JWKS (RS256) on every request; CORS locked to the site origin; payload caps.
- `userId` is always derived from the verified session — client-supplied IDs are ignored; row ownership is checked before update/delete.
- User AI keys: encrypted at rest (AES-256-GCM, scrypt-derived key from `KEY_ENCRYPTION_SECRET`), write-only API (status returns last-4 only), stripped from all generic sync responses.
- The owner env key is usable **only** by the account whose email matches `OWNER_EMAIL`.

## Feature map (where things live)

| Feature | Frontend | Server |
|---|---|---|
| Barcode scan | ScanItem (ZXing + Open Food Facts + learned map) | — |
| Photo item ID | ScanItem photo mode | `claude` (identify-item) |
| **Bulk scan** (photos → review → approve) | BulkScan view (Pantry → Bulk scan) | `pantry` (batch of 10, Haiku→Sonnet) |
| Receipt scan | ScanReceipt (AI vision primary, Tesseract fallback) | `claude` (receipt-extract) |
| Recipe URL/text import | AddRecipeSheet + library overlay | `import` (real page fetch + JSON-LD) |
| **PDF cookbook import** | AddRecipeSheet → PDF tab (pdf.js) | `claude` (recipe-pdf-page) |
| Voice dictation / voice pantry updates | AddRecipeSheet mic · Pantry voice | `claude` (pantry-update) |
| Meal planner (mix / library-only / invent) | MealPlan + plan modal (Swap / 🚫 Never) | `claude` (meal-plan-*) |
| Shopping list quantities | Qty engine (parse → aggregate → pantry subtract) | — |
| One-click Instacart | ShoppingList → Open in Instacart | `instacart` (IDP products link) |
| Recipe repair (steps + ingredients) | Settings → Data → Recipe cleanup | `claude` (normalize-ingredients) |

## Troubleshooting

- **"Sign in to use this feature"** → Clerk keys missing/wrong, or you're signed out.
- **"No AI key on this account"** → Settings → API & prices → connect your Anthropic key.
- **"Server storage not configured"** → `AIRTABLE_TOKEN` / `AIRTABLE_BASE_ID` missing, or Users table lacks the fields above.
- **Instacart button opens storefront + copy list** → `INSTACART_API_KEY` not set (fallback mode working as designed).
- **Everything broken after env changes** → re-deploy; Netlify functions read env at deploy time.
