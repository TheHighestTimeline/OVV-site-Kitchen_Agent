// Kitchen Agent — Claude API proxy (Netlify Function)
//
// SECURITY MODEL (v2):
//   • Every request must carry a valid Clerk session (Authorization: Bearer).
//   • The Anthropic key used is the AUTHENTICATED USER'S own key, stored
//     encrypted on their account (see user-keys.js). The owner account may
//     fall back to the ANTHROPIC_API_KEY env var for testing.
//   • CORS restricted to this site. Payload capped. max_tokens capped.
//
// Request: { task, messages, system?, imageBase64?, images?, mimeType?, model?, max_tokens? }
//   images: [{ base64, mimeType }] — multi-image support (PDF pages, bulk scan)
//
// Model routing:
//   meal-plan-skeleton | substitution | confidence | pantry-update -> Haiku
//   everything else -> Sonnet
//   explicit `model` override respected (allowlisted).

const { MODELS, json, readBody, secured } = require('./_lib/http');
const { resolveAnthropicKey } = require('./_lib/users');

const HAIKU_TASKS = new Set(['meal-plan-skeleton', 'substitution', 'confidence', 'pantry-update']);
const ALLOWED_MODELS = new Set([MODELS.SONNET, MODELS.HAIKU]);

const TOKEN_CAPS = {
  'meal-plan': 6000,
  'meal-plan-skeleton': 1500,
  'meal-plan-day': 2200,
  'substitution': 800,
  'confidence': 1000,
  'pantry-update': 800,
  'identify-item': 500,
  'identify-items': 1500,
  'parse-recipe': 3000,
  'recipe-pdf-page': 4000,
  'receipt-extract': 2500,
  'price-refresh': 6000,
  'suggest': 2500,
  'normalize-ingredients': 3000,
};
const DEFAULT_MAX_TOKENS = 4096;
const HARD_TOKEN_CAP = 8000;

exports.handler = secured(async (event, auth) => {
  const { body, error } = readBody(event);
  if (error) return error;

  const { task, messages, system, imageBase64, images, mimeType, model: modelOverride, max_tokens } = body;

  let model = HAIKU_TASKS.has(task) ? MODELS.HAIKU : MODELS.SONNET;
  if (modelOverride && ALLOWED_MODELS.has(modelOverride)) model = modelOverride;

  const { key: apiKey } = await resolveAnthropicKey(auth);

  let msgs = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  if (msgs.length === 0) {
    return json(event, 400, { error: 'messages array is required' });
  }

  // Attach image(s) to the last user message.
  const imageBlocks = [];
  if (imageBase64) imageBlocks.push({ type: 'image', source: { type: 'base64', media_type: mimeType || 'image/jpeg', data: imageBase64 } });
  if (Array.isArray(images)) {
    for (const img of images.slice(0, 12)) {
      if (img && img.base64) imageBlocks.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType || 'image/jpeg', data: img.base64 } });
    }
  }
  if (imageBlocks.length) {
    const lastIdx = msgs.length - 1;
    const lastMsg = msgs[lastIdx];
    if (lastMsg.role === 'user') {
      const textContent =
        typeof lastMsg.content === 'string'
          ? lastMsg.content
          : Array.isArray(lastMsg.content)
          ? lastMsg.content.map((c) => (c.type === 'text' ? c.text : '')).join(' ')
          : '';
      msgs[lastIdx] = { role: 'user', content: [...imageBlocks, { type: 'text', text: textContent }] };
    }
  }

  const cap = TOKEN_CAPS[task] || DEFAULT_MAX_TOKENS;
  const maxTokens = Math.min(HARD_TOKEN_CAP, Math.max(64, parseInt(max_tokens) || cap));

  const payload = { model, max_tokens: maxTokens, messages: msgs };
  if (system) payload.system = String(system).slice(0, 8000);

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const errText = await response.text();
    console.error(`Anthropic API error ${response.status} (user ${auth.userId}, task ${task})`);
    let friendly = `Anthropic API returned ${response.status}`;
    if (response.status === 401) friendly = 'Your Anthropic API key was rejected. Update it in Settings.';
    if (response.status === 429) friendly = 'Rate limited by Anthropic. Wait a few seconds and try again.';
    if (response.status === 529) friendly = 'Anthropic is overloaded. Try again shortly.';
    return json(event, response.status, { error: friendly, detail: errText.slice(0, 400) });
  }

  const data = await response.json();
  const content = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');

  return json(event, 200, { content, model, usage: data.usage });
});
