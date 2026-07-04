// Kitchen Agent — server-side user records (Airtable `Users` table)
//
// The Users table needs these fields (add them in Airtable, all "Single line text"
// unless noted): userId, email, name, role, anthropicKeyEnc (Long text),
// anthropicKeyLast4, createdAt.
//
// Per-user Anthropic keys live here encrypted (see _lib/crypto.js). The
// decrypted key exists only in function memory for the duration of a request.

const { decrypt } = require('./crypto');

const AT_API = 'https://api.airtable.com/v0';

// warm-invocation cache: clerk userId -> { record, ts }
const _cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

function cfg() {
  const token = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId) {
    const e = new Error('Server storage not configured (set AIRTABLE_TOKEN and AIRTABLE_BASE_ID in Netlify env vars)');
    e.statusCode = 500;
    throw e;
  }
  return { token, baseId };
}

async function atFetch(path, opts = {}) {
  const { token, baseId } = cfg();
  const res = await fetch(`${AT_API}/${baseId}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Airtable ${res.status}`);
    err.statusCode = res.status >= 500 ? 502 : res.status;
    throw err;
  }
  return data;
}

function esc(v) { return String(v).replace(/'/g, "\\'"); }

async function findUser(userId, { fresh = false } = {}) {
  const cached = _cache.get(userId);
  if (!fresh && cached && Date.now() - cached.ts < CACHE_TTL) return cached.record;
  const params = new URLSearchParams();
  params.set('filterByFormula', `{userId}='${esc(userId)}'`);
  params.set('pageSize', '1');
  const data = await atFetch(`/Users?${params}`);
  const record = (data.records || [])[0] || null;
  _cache.set(userId, { record, ts: Date.now() });
  return record;
}

async function ensureUser(auth) {
  const existing = await findUser(auth.userId);
  if (existing) {
    // Keep email/name fresh (cheap, best-effort)
    const f = existing.fields || {};
    if ((auth.email && f.email !== auth.email) || (auth.name && f.name !== auth.name)) {
      try {
        await atFetch('/Users', {
          method: 'PATCH',
          body: JSON.stringify({ records: [{ id: existing.id, fields: {
            ...(auth.email ? { email: auth.email } : {}),
            ...(auth.name ? { name: auth.name } : {}),
          } }], typecast: true }),
        });
      } catch { /* non-fatal */ }
    }
    return existing;
  }
  const data = await atFetch('/Users', {
    method: 'POST',
    body: JSON.stringify({ records: [{ fields: {
      userId: auth.userId,
      email: auth.email || '',
      name: auth.name || '',
      role: auth.isOwner ? 'owner' : 'member',
      createdAt: new Date().toISOString(),
    } }], typecast: true }),
  });
  const record = data.records[0];
  _cache.set(auth.userId, { record, ts: Date.now() });
  return record;
}

async function updateUserFields(recordId, fields, userId) {
  const data = await atFetch('/Users', {
    method: 'PATCH',
    body: JSON.stringify({ records: [{ id: recordId, fields }], typecast: true }),
  });
  if (userId) _cache.delete(userId);
  return data.records[0];
}

/**
 * Resolve the Anthropic API key for this authenticated user.
 * 1. User's own encrypted key (Users.anthropicKeyEnc)
 * 2. Owner fallback: Netlify ANTHROPIC_API_KEY env var (owner account only)
 * Throws { statusCode: 402, code: 'no_api_key' } when neither is available.
 */
async function resolveAnthropicKey(auth) {
  let record = null;
  try { record = await findUser(auth.userId); } catch (e) {
    // Storage down/unconfigured: owner may still use env key
    if (auth.isOwner && process.env.ANTHROPIC_API_KEY) return { key: process.env.ANTHROPIC_API_KEY, source: 'env' };
    throw e;
  }
  const enc = record?.fields?.anthropicKeyEnc;
  if (enc) {
    try { return { key: decrypt(enc), source: 'account' }; }
    catch { /* fall through — corrupted or secret rotated */ }
  }
  if (auth.isOwner && process.env.ANTHROPIC_API_KEY) {
    return { key: process.env.ANTHROPIC_API_KEY, source: 'env' };
  }
  const e = new Error('No AI key on this account. Add your Anthropic API key in Settings → AI & account.');
  e.statusCode = 402;
  e.code = 'no_api_key';
  throw e;
}

module.exports = { findUser, ensureUser, updateUserFields, resolveAnthropicKey };
