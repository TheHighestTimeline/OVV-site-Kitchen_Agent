// Kitchen Agent — shared HTTP helpers for Netlify functions
// CORS locked to the deployed site (plus localhost for dev), JSON helpers,
// payload guard, model constants.

const MODELS = {
  SONNET: 'claude-sonnet-4-6',
  HAIKU: 'claude-haiku-4-5-20251001',
};

function allowedOrigin(event) {
  const origin = event.headers?.origin || event.headers?.Origin || '';
  const allowed = new Set(
    [
      process.env.URL,               // production URL, set by Netlify
      process.env.DEPLOY_PRIME_URL,  // deploy previews
      process.env.EXTRA_ORIGIN,      // optional custom domain
      'http://localhost:8888',
      'http://localhost:8000',
    ].filter(Boolean)
  );
  if (allowed.has(origin)) return origin;
  // Same-origin requests (no Origin header) get the site URL back.
  return process.env.URL || '*';
}

function corsHeaders(event) {
  return {
    'Access-Control-Allow-Origin': allowedOrigin(event),
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function json(event, status, body) {
  return {
    statusCode: status,
    headers: { ...corsHeaders(event), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

function preflight(event) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(event), body: '' };
  }
  return null;
}

/**
 * Parse + validate a POST body. Returns { body } or { error: <response> }.
 * maxBytes guards against oversized base64 payloads (Netlify hard limit ~6MB).
 */
function readBody(event, { maxBytes = 5.5 * 1024 * 1024 } = {}) {
  if (event.httpMethod !== 'POST') {
    return { error: json(event, 405, { error: 'Method Not Allowed' }) };
  }
  const raw = event.body || '';
  if (raw.length > maxBytes) {
    return { error: json(event, 413, { error: 'Payload too large. Resize images before uploading.' }) };
  }
  try {
    return { body: JSON.parse(raw || '{}') };
  } catch {
    return { error: json(event, 400, { error: 'Invalid JSON body' }) };
  }
}

/** Wrap a handler with auth + uniform error mapping. */
function secured(handlerFn) {
  const { requireAuth } = require('./auth');
  return async (event) => {
    const pf = preflight(event);
    if (pf) return pf;
    let auth;
    try {
      auth = await requireAuth(event);
    } catch (e) {
      return json(event, e.statusCode || 401, { error: e.message, code: 'unauthorized' });
    }
    try {
      return await handlerFn(event, auth);
    } catch (e) {
      console.error('Function error:', e.message);
      return json(event, e.statusCode || 500, { error: e.message, code: e.code });
    }
  };
}

module.exports = { MODELS, corsHeaders, json, preflight, readBody, secured };
