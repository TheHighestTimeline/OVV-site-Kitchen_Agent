// Kitchen Agent — Pantry Vision Scanner (Netlify Function)
// Batch identification for bulk pantry onboarding.
// Haiku primary -> Sonnet fallback if confidence < threshold.
// Auth: Clerk session required; runs on the user's own Anthropic key.
//
// POST {
//   images: [{ base64, mimeType, index }],   // up to 10
//   threshold?: 0.85,
//   canonicalNames?: ["Chicken Breast", ...] // optional, improves matching
// }
// Returns { results: [PantryItem, ...] }

const { MODELS, json, readBody, secured } = require('./_lib/http');
const { resolveAnthropicKey } = require('./_lib/users');

const DEFAULT_THRESHOLD = 0.85;
const MAX_BATCH = 10;
const ANTHROPIC_API = 'https://api.anthropic.com/v1/messages';

const visionPrompt = (canonicalNames) => `Analyze this grocery/pantry item image and return ONLY a JSON object. No markdown, no explanation.

Required JSON schema:
{
  "item_name": "<brand and product name, e.g. Hunts Diced Tomatoes>",
  "brand": "<brand name or empty string>",
  "category": "produce | meat | dairy | grain | spice | condiment | canned | frozen | beverage | snack | bakery | household | other",
  "is_food": true|false,
  "total_volume": "<size on label, e.g. 14.5 oz, or empty>",
  "estimated_qty_percent": <integer 0-100, 100 = sealed/full, 0 = empty>,
  "exp_date": "<YYYY-MM-DD from label if visible, else null>",
  "default_expiry_days": <integer, typical shelf life from today for this category if no date visible>,
  "confidence": <float 0.0-1.0>
}

Rules:
- confidence: 1.0 = clear label with all info. 0.5 = blurry. Below 0.7 = very uncertain.
- estimated_qty_percent: estimate from visible fill level; 100 for sealed items.
- default_expiry_days by category: produce 5-10, dairy 10-21, fresh meat 3-5, bakery 5-7, frozen 180, canned 730, dry goods 365, condiments 365, spices 730, household 3650.
${canonicalNames ? `- If the item matches one of these names, use that EXACT name for item_name: ${canonicalNames}` : ''}
- Return ONLY the JSON.`;

async function callVision(base64, mimeType, model, apiKey, prompt) {
  const headers = {
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
    'content-type': 'application/json',
  };
  const payload = {
    model,
    max_tokens: 512,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: mimeType || 'image/jpeg', data: base64 } },
          { type: 'text', text: prompt },
        ],
      },
    ],
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(ANTHROPIC_API, { method: 'POST', headers, body: JSON.stringify(payload) });
    if ((res.status === 429 || res.status === 529) && attempt === 0) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (!res.ok) throw new Error(`Anthropic API ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    let text = (data.content && data.content[0] && data.content[0].text || '{}').trim();
    if (text.startsWith('```')) text = text.replace(/^```json?\n?/, '').replace(/\n?```$/, '').trim();
    const m = text.match(/\{[\s\S]*\}/);
    return JSON.parse(m ? m[0] : text);
  }
  throw new Error('Max retries exceeded');
}

async function processOne(image, threshold, apiKey, prompt) {
  const { base64, mimeType, index } = image;
  try {
    const haikuResult = await callVision(base64, mimeType, MODELS.HAIKU, apiKey, prompt);
    const confidence = parseFloat(haikuResult.confidence || 0);
    if (confidence < threshold) {
      try {
        const sonnetResult = await callVision(base64, mimeType, MODELS.SONNET, apiKey, prompt);
        const sonnetConf = parseFloat(sonnetResult.confidence || 0);
        if (sonnetConf >= confidence) {
          return { ...sonnetResult, index, fallback_used: true, low_confidence: sonnetConf < threshold, model_used: MODELS.SONNET };
        }
      } catch { /* keep haiku result */ }
      return { ...haikuResult, index, fallback_used: false, low_confidence: true, model_used: MODELS.HAIKU };
    }
    return { ...haikuResult, index, fallback_used: false, low_confidence: false, model_used: MODELS.HAIKU };
  } catch (e) {
    return {
      index,
      item_name: 'Unknown',
      brand: '',
      category: 'other',
      is_food: true,
      total_volume: '',
      estimated_qty_percent: 100,
      exp_date: null,
      default_expiry_days: 14,
      confidence: 0,
      fallback_used: false,
      low_confidence: true,
      model_used: MODELS.HAIKU,
      error: e.message,
    };
  }
}

exports.handler = secured(async (event, auth) => {
  const { body, error } = readBody(event);
  if (error) return error;

  const { images, threshold = DEFAULT_THRESHOLD, canonicalNames } = body;
  if (!images || !Array.isArray(images) || images.length === 0) {
    return json(event, 400, { error: 'images array required' });
  }

  const { key: apiKey } = await resolveAnthropicKey(auth);
  const canon = Array.isArray(canonicalNames) ? canonicalNames.slice(0, 250).join(', ') : '';
  const prompt = visionPrompt(canon);

  const batch = images.slice(0, MAX_BATCH).map((img, i) => ({ ...img, index: img.index != null ? img.index : i }));
  const results = await Promise.all(batch.map((img) => processOne(img, threshold, apiKey, prompt)));
  results.sort((a, b) => a.index - b.index);

  return json(event, 200, { results, count: results.length });
});
