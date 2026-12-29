/**
 * التحقق من Google ID token على السيرفر — نسخة JavaScript من الوحدة المرجعية
 * في google-auth (نفس منطق digital-memory المُشغَّل على الإنتاج).
 * التوقيع بمفاتيح جوجل المنشورة، ثم iss، ثم aud (لازم يساوي عميل الويب)، ثم exp،
 * ثم بريد موثّق. لا يُصدَّق أي شيء من العميل غير التوكن نفسه.
 */

const VALID_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const DEFAULT_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const JWKS_TTL_MS = 60 * 60 * 1000;

let cache = null;

export class GoogleAuthError extends Error {
  constructor(code, message, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function b64urlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function decodeJson(value) {
  try {
    return JSON.parse(new TextDecoder().decode(b64urlToBytes(value)));
  } catch {
    throw new GoogleAuthError('google_token_invalid', 'رمز الدخول من Google غير صالح');
  }
}

async function loadKeys(url, force = false) {
  if (!force && cache && cache.url === url && Date.now() - cache.at < JWKS_TTL_MS) return cache.keys;
  const response = await fetch(url);
  if (!response.ok) throw new GoogleAuthError('google_jwks_failed', 'تعذر جلب مفاتيح Google', 502);
  const body = await response.json();
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
    try {
      const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      keys.set(jwk.kid, key);
    } catch {
      // مفتاح غير قابل للاستيراد — نتخطاه
    }
  }
  if (keys.size === 0) throw new GoogleAuthError('google_jwks_empty', 'مفاتيح Google غير قابلة للاستخدام', 502);
  cache = { url, keys, at: Date.now() };
  return keys;
}

export async function verifyGoogleIdToken(idToken, opts) {
  const skew = opts.clockSkewSeconds ?? 120;
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new GoogleAuthError('google_token_invalid', 'رمز الدخول من Google غير صالح');

  const [headerPart, payloadPart, signaturePart] = parts;
  const header = decodeJson(headerPart);
  if (header.alg !== 'RS256' || !header.kid) throw new GoogleAuthError('google_token_invalid', 'خوارزمية توقيع Google غير مدعومة');

  const url = opts.jwksUrl || DEFAULT_JWKS;
  let keys = await loadKeys(url);
  let key = keys.get(header.kid);
  if (!key) {
    keys = await loadKeys(url, true);
    key = keys.get(header.kid);
  }
  if (!key) throw new GoogleAuthError('google_token_invalid', 'مفتاح توقيع Google غير معروف');

  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(signaturePart), signed);
  if (!valid) throw new GoogleAuthError('google_token_invalid', 'توقيع رمز الدخول غير صحيح');

  const claims = decodeJson(payloadPart);
  if (!claims.iss || !VALID_ISSUERS.has(claims.iss)) throw new GoogleAuthError('google_token_invalid', 'مصدر رمز الدخول غير معروف');
  if (!opts.clientId || claims.aud !== opts.clientId) throw new GoogleAuthError('google_token_audience', 'رمز الدخول ليس لهذا التطبيق');
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + skew < now) throw new GoogleAuthError('google_token_expired', 'انتهت صلاحية رمز الدخول');
  if (typeof claims.iat === 'number' && claims.iat - skew > now) throw new GoogleAuthError('google_token_invalid', 'وقت إصدار رمز الدخول غير منطقي');
  if (!claims.sub || !claims.email) throw new GoogleAuthError('google_token_invalid', 'رمز الدخول لا يحمل بريدًا');
  if (!(claims.email_verified === true || claims.email_verified === 'true')) throw new GoogleAuthError('email_unverified', 'بريد حساب Google غير موثّق', 403);

  return { sub: claims.sub, email: claims.email, name: claims.name ?? null, nonce: claims.nonce ?? null };
}

export function allowedEmails(csv) {
  return String(csv || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export function assertAllowedOwner(identity, csv) {
  const allowed = allowedEmails(csv);
  if (allowed.length === 0) throw new GoogleAuthError('owner_email_missing', 'لم يُضبط بريد المالك على الخادم', 503);
  if (!allowed.includes(String(identity.email).trim().toLowerCase())) {
    throw new GoogleAuthError('email_not_allowed', 'هذا الحساب غير مسموح له بالدخول', 403);
  }
}
