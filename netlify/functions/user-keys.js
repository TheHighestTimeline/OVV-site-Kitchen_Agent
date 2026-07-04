// Kitchen Agent — per-account API key management (Netlify Function)
//
// The ONLY endpoint that ever touches a raw user API key. The key is:
//   1. validated with a 1-token ping against Anthropic,
//   2. encrypted (AES-256-GCM, _lib/crypto.js),
//   3. stored on the user's Airtable Users record.
// It is never returned to the client again — status responses expose last4 only.
//
// POST { action: 'status' }                 -> { hasKey, last4, source }
// POST { action: 'set', anthropicKey }      -> { ok, last4 }
// POST { action: 'delete' }                 -> { ok }

const { json, readBody, secured } = require('./_lib/http');
const { encrypt } = require('./_lib/crypto');
const { ensureUser, updateUserFields, findUser } = require('./_lib/users');

async function validateAnthropicKey(key) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  if (res.status === 401 || res.status === 403) return { ok: false, reason: 'Anthropic rejected this key. Double-check it (starts with sk-ant-).' };
  // 200 or even 429/529 means the key itself authenticated.
  return { ok: true };
}

exports.handler = secured(async (event, auth) => {
  const { body, error } = readBody(event, { maxBytes: 10 * 1024 });
  if (error) return error;
  const { action } = body;

  if (action === 'status') {
    let record = null;
    try { record = await findUser(auth.userId, { fresh: true }); } catch (e) {
      return json(event, 200, { hasKey: false, last4: null, source: null, storage: 'unconfigured', storageError: e.message, isOwner: auth.isOwner, envFallback: auth.isOwner && !!process.env.ANTHROPIC_API_KEY });
    }
    const hasKey = !!record?.fields?.anthropicKeyEnc;
    return json(event, 200, {
      hasKey,
      last4: record?.fields?.anthropicKeyLast4 || null,
      source: hasKey ? 'account' : (auth.isOwner && process.env.ANTHROPIC_API_KEY ? 'env' : null),
      isOwner: auth.isOwner,
      envFallback: auth.isOwner && !!process.env.ANTHROPIC_API_KEY,
    });
  }

  if (action === 'set') {
    const key = String(body.anthropicKey || '').trim();
    if (!/^sk-ant-/.test(key) || key.length < 20) {
      return json(event, 400, { error: 'That does not look like an Anthropic API key (should start with sk-ant-).' });
    }
    const check = await validateAnthropicKey(key);
    if (!check.ok) return json(event, 400, { error: check.reason });
    const record = await ensureUser(auth);
    await updateUserFields(record.id, {
      anthropicKeyEnc: encrypt(key),
      anthropicKeyLast4: key.slice(-4),
    }, auth.userId);
    return json(event, 200, { ok: true, last4: key.slice(-4) });
  }

  if (action === 'delete') {
    const record = await findUser(auth.userId, { fresh: true });
    if (record) {
      await updateUserFields(record.id, { anthropicKeyEnc: '', anthropicKeyLast4: '' }, auth.userId);
    }
    return json(event, 200, { ok: true });
  }

  return json(event, 400, { error: 'Unknown action' });
});
