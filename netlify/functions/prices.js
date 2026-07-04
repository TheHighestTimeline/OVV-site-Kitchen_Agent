// Kitchen Agent — Real-Time Price Lookup (Netlify Function)
// Pluggable price-source layer. Auth: Clerk session required (these sources
// spend the operator's API credits, so they are not left open to the internet).
//
// SETUP (wire any combination):
//   Kroger Developer API (free): KROGER_CLIENT_ID, KROGER_CLIENT_SECRET, KROGER_LOCATION_ID
//   SerpAPI (paid):              SERPAPI_KEY
//   Browserless.io (paid):       BROWSERLESS_API_KEY
//
// POST { "ingredient": "chicken breast", "stores": ["kroger","walmart"], "zip": "33602", "locationId": "..." }
// Returns { "results": [{ store, price, unit, label, source, on_sale?, url? }], configured }

const { json, readBody, secured } = require('./_lib/http');

// -- Source: Kroger Developer API ------------------------------------
let krogerToken = { value: null, expires_at: 0 };
async function krogerGetToken() {
  if (krogerToken.value && krogerToken.expires_at > Date.now()) return krogerToken.value;
  const id = process.env.KROGER_CLIENT_ID;
  const secret = process.env.KROGER_CLIENT_SECRET;
  if (!id || !secret) return null;
  const auth = Buffer.from(id + ':' + secret).toString('base64');
  const res = await fetch('https://api.kroger.com/v1/connect/oauth2/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + auth,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=product.compact',
  });
  if (!res.ok) return null;
  const d = await res.json();
  krogerToken = { value: d.access_token, expires_at: Date.now() + (d.expires_in - 60) * 1000 };
  return krogerToken.value;
}

async function lookupKroger(ingredient, locationId) {
  const token = await krogerGetToken();
  if (!token) return null;
  const loc = locationId || process.env.KROGER_LOCATION_ID;
  if (!loc) return null;
  const url = new URL('https://api.kroger.com/v1/products');
  url.searchParams.set('filter.term', ingredient);
  url.searchParams.set('filter.locationId', loc);
  url.searchParams.set('filter.limit', '5');
  const res = await fetch(url.toString(), { headers: { Authorization: 'Bearer ' + token } });
  if (!res.ok) return null;
  const d = await res.json();
  const items = (d && d.data) || [];
  let best = null;
  for (const it of items) {
    const p = it && it.items && it.items[0] && it.items[0].price;
    if (!p) continue;
    const price = p.promo || p.regular;
    if (!price) continue;
    if (!best || price < best.price) {
      best = {
        store: 'kroger',
        price,
        unit: it.items[0].size || 'each',
        label: it.description,
        source: 'kroger_api',
        on_sale: !!p.promo && p.promo < p.regular,
      };
    }
  }
  return best;
}

// -- Source: SerpAPI (Walmart / Google Shopping) ----------------------
async function lookupSerpapi(ingredient, store) {
  const key = process.env.SERPAPI_KEY;
  if (!key) return null;
  const engine = store === 'walmart' ? 'walmart' : 'google_shopping';
  const url = new URL('https://serpapi.com/search.json');
  url.searchParams.set('engine', engine);
  url.searchParams.set('q', ingredient);
  url.searchParams.set('api_key', key);
  if (engine === 'google_shopping') url.searchParams.set('num', '5');
  try {
    const res = await fetch(url.toString());
    if (!res.ok) return null;
    const d = await res.json();
    const list = d.organic_results || d.shopping_results || d.products_results || [];
    const first = list[0];
    if (!first) return null;
    const offer = first.primary_offer || {};
    const priceStr = String(offer.offer_price || first.price || '').replace(/[^0-9.]/g, '');
    const price = parseFloat(priceStr);
    if (!price) return null;
    return {
      store: store || 'serpapi',
      price,
      unit: 'each',
      label: first.title || ingredient,
      source: 'serpapi_' + engine,
      url: first.product_page_url || first.link || null,
    };
  } catch { return null; }
}

// -- Source: Browserless.io (rendered-page scrape, experimental) ------
async function lookupBrowserless(ingredient, retailer) {
  const key = process.env.BROWSERLESS_API_KEY;
  if (!key) return null;
  const searchUrls = {
    walmart: `https://www.walmart.com/search?q=${encodeURIComponent(ingredient)}`,
    amazon: `https://www.amazon.com/s?k=${encodeURIComponent(ingredient)}&i=grocery`,
    target: `https://www.target.com/s?searchTerm=${encodeURIComponent(ingredient)}`,
    aldi: `https://www.aldi.us/en/products/search/?q=${encodeURIComponent(ingredient)}`,
  };
  const url = searchUrls[retailer] || searchUrls.walmart;
  try {
    const res = await fetch(`https://chrome.browserless.io/content?token=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, waitFor: 1500 }),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const priceMatch = html.match(/\$\s?(\d+(?:\.\d{2})?)/);
    const labelMatch = html.match(/<span[^>]*data-automation-id="product-title"[^>]*>([^<]+)<\/span>/)
      || html.match(/<h2[^>]*aria-label="([^"]+)"/)
      || html.match(/<a[^>]*"product-title-link[^>]*>([^<]+)/);
    if (!priceMatch) return null;
    const price = parseFloat(priceMatch[1]);
    if (!price || price > 500) return null;
    return {
      store: retailer || 'walmart',
      price,
      unit: 'each',
      label: (labelMatch && labelMatch[1].slice(0, 80)) || ingredient,
      source: 'browserless_' + (retailer || 'walmart'),
      url,
      experimental: true,
    };
  } catch { return null; }
}

// -- Handler -----------------------------------------------------------
exports.handler = secured(async (event) => {
  const { body, error } = readBody(event, { maxBytes: 50 * 1024 });
  if (error) return error;

  const { ingredient, stores = ['kroger', 'walmart'], locationId } = body;
  if (!ingredient || typeof ingredient !== 'string') {
    return json(event, 400, { error: 'ingredient (string) is required' });
  }

  const configured = !!(
    (process.env.KROGER_CLIENT_ID && process.env.KROGER_CLIENT_SECRET) ||
    process.env.SERPAPI_KEY ||
    process.env.BROWSERLESS_API_KEY
  );
  if (!configured) return json(event, 200, { results: [], configured: false });

  const jobs = [];
  const wants = new Set((Array.isArray(stores) ? stores : [stores]).map(String));
  if (wants.has('kroger')) jobs.push(lookupKroger(ingredient, locationId));
  if (wants.has('walmart')) {
    jobs.push(lookupSerpapi(ingredient, 'walmart'));
    jobs.push(lookupBrowserless(ingredient, 'walmart'));
  }
  if (wants.has('serpapi') || wants.has('google')) jobs.push(lookupSerpapi(ingredient, null));
  for (const r of ['amazon', 'target', 'aldi']) {
    if (wants.has(r)) jobs.push(lookupBrowserless(ingredient, r));
  }

  const settled = await Promise.allSettled(jobs);
  const results = [];
  const seen = new Set();
  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value && !seen.has(s.value.store)) {
      seen.add(s.value.store);
      results.push(s.value);
    }
  }

  return json(event, 200, { results, configured: true });
});
