import crypto from 'crypto';

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), the profile every free authenticator app supports. No dependency and no external service. */
const STEP_SECONDS = 30;
const DIGITS = 6;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

export function currentStep(now = Date.now()): number { return Math.floor(now / 1000 / STEP_SECONDS); }

export function totpAt(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', secret).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** The matching time step (one step of clock drift either way), or null. Steps at or before `lastUsedStep` are refused (no replay). */
export function matchTotp(secret: Buffer, code: string, lastUsedStep: number, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = currentStep(now);
  let match: number | null = null;
  for (const candidate of [step - 1, step, step + 1]) {
    const equal = crypto.timingSafeEqual(Buffer.from(totpAt(secret, candidate)), Buffer.from(code));
    if (equal && candidate > lastUsedStep) match = candidate;
  }
  return match;
}

function encryptionKey(sessionSecret: string): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', sessionSecret, 'eqfal', 'mfa-secret-v1', 32));
}

export function encryptSecret(secret: Buffer, sessionSecret: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(sessionSecret), iv);
  const data = Buffer.concat([cipher.update(secret), cipher.final()]);
  return ['v1', iv, cipher.getAuthTag(), data].map((part) => (typeof part === 'string' ? part : part.toString('base64url'))).join('.');
}

/** Throws when SESSION_SECRET changed since enrollment (the administrator then resets the second factor). */
export function decryptSecret(stored: string, sessionSecret: string): Buffer {
  const [version, iv, tag, data] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unsupported MFA secret format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(sessionSecret), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]);
}
