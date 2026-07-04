// Kitchen Agent — at-rest encryption for per-user API keys (AES-256-GCM)
//
// Required env: KEY_ENCRYPTION_SECRET — any long random string (32+ chars).
// Generate one with:  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
//
// Ciphertext format (base64): [12-byte IV][16-byte auth tag][ciphertext]
// Keys are NEVER logged and NEVER returned to the client after being stored.

const crypto = require('crypto');

let _derived = null;
function key() {
  const secret = process.env.KEY_ENCRYPTION_SECRET;
  if (!secret || secret.length < 16) {
    const e = new Error('KEY_ENCRYPTION_SECRET is not set (add a long random string in Netlify env vars)');
    e.statusCode = 500;
    throw e;
  }
  if (!_derived) _derived = crypto.scryptSync(secret, 'kitchen-agent-key-v1', 32);
  return _derived;
}

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decrypt(b64) {
  const buf = Buffer.from(String(b64), 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

module.exports = { encrypt, decrypt };
