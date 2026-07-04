// Kitchen Agent — Push Notification Sender (Netlify Function)
// Auth: Clerk session required.
// SETUP:
//   1. Generate a VAPID keypair: npx web-push generate-vapid-keys
//   2. In Netlify env vars, add:
//        VAPID_PUBLIC_KEY  = <publishable key, also used by the client>
//        VAPID_PRIVATE_KEY = <private key>
//        VAPID_SUBJECT     = mailto:you@example.com
//
// Until the env vars are set, this endpoint returns a friendly "not configured"
// response. The in-app reminder system continues to work without it.
//
// POST body shape:
// {
//   "subscription": { "endpoint": "...", "keys": { "p256dh": "...", "auth": "..." } },
//   "payload": { "title": "Thaw the chicken tonight", "body": "Tomorrow's plan needs it", "tag": "thaw-...", "url": "/" }
// }

const { corsHeaders, secured, readBody } = require('./_lib/http');

exports.handler = secured(async (event) => {
  const headers = { ...corsHeaders(event), 'Content-Type': 'application/json' };

  const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY;
  const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY;
  const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:hello@example.com';

  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        configured: false,
        publicKey: null,
        message: 'Push not configured. Add VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY env vars in Netlify to enable real push.',
      }),
    };
  }

  // Lightweight probe (POST with no subscription): return public key for client subscribe
  const { body, error } = readBody(event, { maxBytes: 20 * 1024 });
  if (error) return error;

  if (!body.subscription) {
    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ configured: true, publicKey: VAPID_PUBLIC }),
    };
  }

  let webpush;
  try { webpush = require('web-push'); }
  catch (e) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'web-push package not installed. Run `npm install web-push` in your project root and re-deploy.',
      }),
    };
  }

  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  try {
    const result = await webpush.sendNotification(body.subscription, JSON.stringify(body.payload || {}));
    return { statusCode: 200, headers, body: JSON.stringify({ ok: true, result }) };
  } catch (e) {
    return {
      statusCode: e.statusCode || 500,
      headers,
      body: JSON.stringify({ error: e.message, body: e.body }),
    };
  }
});
