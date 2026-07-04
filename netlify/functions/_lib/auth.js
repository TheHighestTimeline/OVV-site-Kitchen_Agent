// Kitchen Agent — Clerk session verification (dependency-free)
//
// Verifies the Clerk session JWT sent by the frontend in the
// `Authorization: Bearer <token>` header. Signature is checked against the
// Clerk instance JWKS (RS256), plus exp/nbf. The frontend-API domain is
// derived from CLERK_PUBLISHABLE_KEY (pk_test_... / pk_live_... encode the
// domain in base64), or set CLERK_JWKS_URL explicitly.
//
// Required env:
//   CLERK_PUBLISHABLE_KEY  (or CLERK_JWKS_URL)
//   CLERK_SECRET_KEY       (used to fetch the user's email for owner checks)
// Optional env:
//   OWNER_EMAIL            (defaults to tanner@onevibemediagroup.com)

const crypto = require('crypto');

const OWNER_EMAIL = (process.env.OWNER_EMAIL || 'tanner@onevibemediagroup.com').toLowerCase();

// ── module-scope caches (persist across warm invocations) ──
let _jwks = { keys: null, fetchedAt: 0 };
const _emailCache = new Map(); // clerk userId -> { email, name, ts }

function b64urlToBuf(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function frontendApiFromPk(pk) {
  // pk_test_<base64("foo-bar-12.clerk.accounts.dev$")>
  const m = /^pk_(test|live)_(.+)$/.exec(pk || '');
  if (!m) return null;
  try {
    const domain = Buffer.from(m[2], 'base64').toString('utf8').replace(/\$$/, '');
    return domain || null;
  } catch { return null; }
}

function jwksUrl() {
  if (process.env.CLERK_JWKS_URL) return process.env.CLERK_JWKS_URL;
  const domain = frontendApiFromPk(process.env.CLERK_PUBLISHABLE_KEY);
  return domain ? `https://${domain}/.well-known/jwks.json` : null;
}

async function getJwks(force = false) {
  const TTL = 60 * 60 * 1000; // 1h
  if (!force && _jwks.keys && Date.now() - _jwks.fetchedAt < TTL) return _jwks.keys;
  const url = jwksUrl();
  if (!url) throw new Error('Clerk is not configured (set CLERK_PUBLISHABLE_KEY in Netlify env vars)');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const data = await res.json();
  _jwks = { keys: data.keys || [], fetchedAt: Date.now() };
  return _jwks.keys;
}

async function verifyToken(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed token');
  const header = JSON.parse(b64urlToBuf(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64urlToBuf(parts[1]).toString('utf8'));
  if (header.alg !== 'RS256') throw new Error('Unexpected token algorithm');

  let keys = await getJwks();
  let jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) { keys = await getJwks(true); jwk = keys.find(k => k.kid === header.kid); }
  if (!jwk) throw new Error('Signing key not found');

  const pubKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify(
    'RSA-SHA256',
    Buffer.from(parts[0] + '.' + parts[1]),
    pubKey,
    b64urlToBuf(parts[2])
  );
  if (!ok) throw new Error('Invalid token signature');

  const now = Math.floor(Date.now() / 1000);
  const skew = 10;
  if (typeof payload.exp === 'number' && now > payload.exp + skew) throw new Error('Token expired');
  if (typeof payload.nbf === 'number' && now < payload.nbf - skew) throw new Error('Token not yet valid');
  if (!payload.sub) throw new Error('Token missing subject');
  return payload;
}

// Fetch email + name from Clerk's backend API (cached 10 min per user).
async function getClerkUser(userId) {
  const cached = _emailCache.get(userId);
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) return cached;
  const secret = process.env.CLERK_SECRET_KEY;
  if (!secret) return { email: '', name: '', ts: Date.now() };
  const res = await fetch(`https://api.clerk.com/v1/users/${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) return { email: '', name: '', ts: Date.now() };
  const u = await res.json();
  const primary = (u.email_addresses || []).find(e => e.id === u.primary_email_address_id)
    || (u.email_addresses || [])[0];
  const out = {
    email: (primary?.email_address || '').toLowerCase(),
    name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || '',
    ts: Date.now(),
  };
  _emailCache.set(userId, out);
  return out;
}

/**
 * Authenticate a Netlify function event.
 * Returns { userId, email, name, isOwner } or throws { statusCode: 401, message }.
 */
async function requireAuth(event) {
  const authz = event.headers?.authorization || event.headers?.Authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(authz);
  if (!m) { const e = new Error('Sign in required'); e.statusCode = 401; throw e; }
  let payload;
  try {
    payload = await verifyToken(m[1]);
  } catch (err) {
    const e = new Error('Invalid session: ' + err.message); e.statusCode = 401; throw e;
  }
  const { email, name } = await getClerkUser(payload.sub);
  return {
    userId: payload.sub,
    email,
    name,
    isOwner: !!email && email === OWNER_EMAIL,
  };
}

module.exports = { requireAuth, OWNER_EMAIL };
