// Kitchen Agent — Airtable sync proxy (Netlify Function)
//
// SECURITY MODEL (v2):
//   • Clerk session required. userId is ALWAYS the verified session subject —
//     any client-supplied userId is ignored, so users can only touch their rows.
//   • upsert forces fields.userId = session user on every record.
//   • update/delete verify the target records belong to the session user first.
//   • listUsers is owner-only.
//
// Required env: AIRTABLE_TOKEN, AIRTABLE_BASE_ID
//
// Actions:
//   listForUser  { table }                    -> { records }
//   upsert       { table, records: [...] }    -> { records }
//   delete       { table, ids: [...] }        -> { deleted }
//   ensureUser   {}                           -> { user }
//   listUsers    {} (owner only)              -> { users }

const { json, readBody, secured } = require('./_lib/http');
const { ensureUser } = require('./_lib/users');

const ALLOWED_TABLES = new Set([
  'Users', 'Pantry', 'Plan', 'CustomRecipes', 'Orders', 'Profile', 'CookedMarks',
]);

const AT_API = 'https://api.airtable.com/v0';

function env() {
  const token = process.env.AIRTABLE_TOKEN;
  const baseId = process.env.AIRTABLE_BASE_ID;
  if (!token || !baseId) {
    const e = new Error('AIRTABLE_TOKEN or AIRTABLE_BASE_ID is not set in Netlify environment variables.');
    e.statusCode = 500;
    throw e;
  }
  return { token, baseId };
}

async function atFetch(path, opts = {}) {
  const { token, baseId } = env();
  const res = await fetch(`${AT_API}/${baseId}${path}`, {
    ...opts,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.error?.type || `Airtable ${res.status}`);
    err.statusCode = res.status;
    err.detail = data;
    throw err;
  }
  return data;
}

const escf = (v) => String(v).replace(/'/g, "\\'");
const userFilterFormula = (userId) => `{userId}='${escf(userId)}'`;

async function listAll(table, formula) {
  const records = [];
  let offset;
  do {
    const params = new URLSearchParams();
    if (formula) params.set('filterByFormula', formula);
    params.set('pageSize', '100');
    if (offset) params.set('offset', offset);
    const data = await atFetch(`/${encodeURIComponent(table)}?${params}`);
    records.push(...(data.records || []));
    offset = data.offset;
  } while (offset);
  return records;
}

// Fetch the user's records in a table and confirm the given ids are all theirs.
async function assertOwnership(table, ids, userId) {
  const owned = await listAll(table, userFilterFormula(userId));
  const ownedIds = new Set(owned.map(r => r.id));
  const foreign = ids.filter(id => !ownedIds.has(id));
  if (foreign.length) {
    const e = new Error('Some records do not belong to your account.');
    e.statusCode = 403;
    throw e;
  }
}

// SENSITIVE user fields that must never round-trip through the generic sync API.
const PROTECTED_USER_FIELDS = ['anthropicKeyEnc', 'anthropicKeyLast4', 'role'];
function stripProtected(record) {
  if (!record || !record.fields) return record;
  const fields = { ...record.fields };
  for (const f of PROTECTED_USER_FIELDS) delete fields[f];
  return { ...record, fields };
}

async function batchUpsert(table, records, userId) {
  const out = [];
  const updates = records.filter(r => r.id);
  if (updates.length) await assertOwnership(table, updates.map(r => r.id), userId);

  for (let i = 0; i < records.length; i += 10) {
    const chunk = records.slice(i, i + 10);
    const creates = chunk.filter(r => !r.id);
    const patches = chunk.filter(r => r.id);

    if (creates.length) {
      const data = await atFetch(`/${encodeURIComponent(table)}`, {
        method: 'POST',
        body: JSON.stringify({
          records: creates.map(r => ({ fields: { ...stripProtected(r).fields, userId } })),
          typecast: true,
        }),
      });
      out.push(...(data.records || []));
    }
    if (patches.length) {
      const data = await atFetch(`/${encodeURIComponent(table)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          records: patches.map(r => ({ id: r.id, fields: { ...stripProtected(r).fields, userId } })),
          typecast: true,
        }),
      });
      out.push(...(data.records || []));
    }
  }
  return out;
}

async function batchDelete(table, ids, userId) {
  await assertOwnership(table, ids, userId);
  const deleted = [];
  for (let i = 0; i < ids.length; i += 10) {
    const chunk = ids.slice(i, i + 10);
    const params = new URLSearchParams();
    chunk.forEach(id => params.append('records[]', id));
    const data = await atFetch(`/${encodeURIComponent(table)}?${params}`, { method: 'DELETE' });
    deleted.push(...(data.records || []).map(r => r.id));
  }
  return deleted;
}

exports.handler = secured(async (event, auth) => {
  const { body, error } = readBody(event);
  if (error) return error;

  const { action, table } = body;
  if (table && !ALLOWED_TABLES.has(table)) {
    return json(event, 400, { error: `Unknown table: ${table}` });
  }
  const userId = auth.userId; // NEVER trust a client-supplied userId

  switch (action) {
    case 'listForUser': {
      if (!table) return json(event, 400, { error: 'table required' });
      let records = await listAll(table, userFilterFormula(userId));
      if (table === 'Users') records = records.map(stripProtected);
      return json(event, 200, { records });
    }

    case 'upsert': {
      const { records } = body;
      if (!Array.isArray(records)) return json(event, 400, { error: 'records[] required' });
      if (table === 'Users') return json(event, 403, { error: 'Users table is managed by the server.' });
      const out = await batchUpsert(table, records, userId);
      return json(event, 200, { records: out });
    }

    case 'delete': {
      const { ids } = body;
      if (!Array.isArray(ids) || !ids.length) return json(event, 200, { deleted: [] });
      if (table === 'Users') return json(event, 403, { error: 'Users table is managed by the server.' });
      const deleted = await batchDelete(table, ids, userId);
      return json(event, 200, { deleted });
    }

    case 'ensureUser': {
      const user = await ensureUser(auth);
      return json(event, 200, { user: stripProtected(user) });
    }

    case 'listUsers': {
      if (!auth.isOwner) return json(event, 403, { error: 'Owner only.' });
      const records = await listAll('Users');
      return json(event, 200, { users: records.map(stripProtected) });
    }

    default:
      return json(event, 400, { error: `Unknown action: ${action}` });
  }
});
