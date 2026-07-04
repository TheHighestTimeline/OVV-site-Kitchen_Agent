// Kitchen Agent — Instacart shoppable-list creator (Netlify Function)
//
// Creates a pre-filled Instacart shopping page (with real quantities/units)
// from the user's shopping list. One click in the app → this function →
// Instacart URL → user picks store + checkout time and pays on Instacart.
//
// SETUP:
//   INSTACART_API_KEY   — Instacart Developer Platform key (https://docs.instacart.com/developer_platform_api/)
//   INSTACART_API_BASE  — optional; defaults to https://connect.instacart.com
//                         (use https://connect.dev.instacart.tools for the dev sandbox)
//   COMPOSIO_API_KEY    — optional fallback if you prefer Composio's wrapper
//
// Auth: Clerk session required.
//
// POST {
//   title?: "Kitchen Agent — Week of Jul 6",
//   items: [{ name, qty?, unit?, display? }],
//   retailer?: "aldi",            // used only for fallback links
//   linkback?: "https://..."      // partner linkback URL shown on the page
// }
// Returns { url, provider: 'instacart'|'composio'|'fallback', item_count, fallback_reason? }

const { json, readBody, secured } = require('./_lib/http');

const IDP_BASE = process.env.INSTACART_API_BASE || 'https://connect.instacart.com';

// Instacart IDP accepts these measurement units; anything else goes in display_text only.
const IDP_UNITS = new Set([
  'cup', 'cups', 'fl oz', 'gallon', 'ml', 'liter', 'pint', 'quart', 'tablespoon', 'teaspoon',
  'g', 'kg', 'lb', 'lbs', 'oz', 'each', 'bunch', 'can', 'package', 'packet', 'large', 'medium', 'small',
]);

function toIdpIngredient(item) {
  const name = String(item.name || '').trim().slice(0, 120);
  const qty = Number(item.qty) > 0 ? Number(item.qty) : 1;
  const unitRaw = String(item.unit || 'each').toLowerCase().trim();
  const unit = IDP_UNITS.has(unitRaw) ? unitRaw : 'each';
  return {
    name,
    display_text: (item.display || `${qty} ${unitRaw} ${name}`).slice(0, 160),
    measurements: [{ quantity: qty, unit }],
  };
}

async function createViaIdp({ title, items, linkback }) {
  const key = process.env.INSTACART_API_KEY;
  if (!key) return null;
  const payload = {
    title: title || 'Kitchen Agent Shopping List',
    link_type: 'shopping_list',
    line_items: items.map((item) => ({
      name: String(item.name || '').trim().slice(0, 120),
      quantity: Number(item.qty) > 0 ? Number(item.qty) : 1,
      unit: IDP_UNITS.has(String(item.unit || '').toLowerCase().trim()) ? String(item.unit).toLowerCase().trim() : 'each',
      display_text: (item.display || item.name || '').slice(0, 160),
    })),
    landing_page_configuration: {
      partner_linkback_url: linkback || process.env.URL || 'https://kitchen-agent.netlify.app',
      enable_pantry_items: true,
    },
  };

  // Primary: products_link (shopping list page)
  let res = await fetch(`${IDP_BASE}/idp/v1/products/products_link`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // Some IDP accounts only have the recipe endpoint — retry there.
  if (res.status === 404 || res.status === 403) {
    res = await fetch(`${IDP_BASE}/idp/v1/products/recipe`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: payload.title,
        author: 'Kitchen Agent',
        servings: 4,
        ingredients: items.map(toIdpIngredient),
        landing_page_configuration: payload.landing_page_configuration,
      }),
    });
  }

  if (!res.ok) {
    const errText = (await res.text()).slice(0, 300);
    const e = new Error(`Instacart API ${res.status}: ${errText}`);
    e.transient = res.status >= 500 || res.status === 429;
    throw e;
  }
  const data = await res.json();
  const url = data.products_link_url || data.response?.products_link_url || data.url;
  if (!url) throw new Error('Instacart returned no URL');
  return { url, provider: 'instacart' };
}

async function createViaComposio({ title, items }) {
  const key = process.env.COMPOSIO_API_KEY;
  if (!key) return null;
  const res = await fetch(
    'https://backend.composio.dev/api/v2/actions/INSTACART_CREATE_SHOPPING_LIST_PAGE/execute',
    {
      method: 'POST',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entityId: 'default',
        input: {
          title: title || 'Kitchen Agent Shopping List',
          ingredients: items.map((item) => ({
            name: item.name,
            quantity: String(item.qty || '1'),
            unit: item.unit || '',
            display_text: item.display || `${item.qty || 1} ${item.unit || ''} ${item.name}`.trim(),
          })),
        },
      }),
    }
  );
  if (!res.ok) throw new Error(`Composio API ${res.status}`);
  const data = await res.json();
  const url = data?.response?.data?.products_link_url || data?.data?.products_link_url || data?.result?.url || data?.url;
  if (!url) throw new Error('Composio returned no URL');
  return { url, provider: 'composio' };
}

exports.handler = secured(async (event) => {
  const { body, error } = readBody(event, { maxBytes: 200 * 1024 });
  if (error) return error;

  const { title, items, retailer = 'aldi', linkback } = body;
  if (!Array.isArray(items) || items.length === 0) {
    return json(event, 400, { error: 'items array is required' });
  }
  const clean = items
    .filter((i) => i && i.name)
    .slice(0, 150);
  if (!clean.length) return json(event, 400, { error: 'no valid items' });

  const reasons = [];

  // 1. Instacart Developer Platform (the real integration)
  try {
    const r = await createViaIdp({ title, items: clean, linkback });
    if (r) return json(event, 200, { ...r, item_count: clean.length });
    reasons.push('INSTACART_API_KEY not set');
  } catch (e) {
    reasons.push(e.message);
  }

  // 2. Composio wrapper (optional)
  try {
    const r = await createViaComposio({ title, items: clean });
    if (r) return json(event, 200, { ...r, item_count: clean.length });
    if (!process.env.COMPOSIO_API_KEY) reasons.push('COMPOSIO_API_KEY not set');
  } catch (e) {
    reasons.push('composio: ' + e.message);
  }

  // 3. Honest fallback: no fake "search everything at once" URL — return the
  //    storefront link and tell the client to show its copyable-list UI.
  return json(event, 200, {
    url: `https://www.instacart.com/store/${encodeURIComponent(retailer)}/storefront`,
    provider: 'fallback',
    item_count: clean.length,
    fallback_reason: reasons.join(' | ') || 'No Instacart integration configured',
  });
});
