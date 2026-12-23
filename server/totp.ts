import crypto from 'crypto';
import QRCode from 'qrcode';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

export function computeTotpCode(secretBase32: string, stepOffset = 0, nowMs = Date.now()): string {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(nowMs / 30_000) + stepOffset;
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

export function verifyTotpToken(secretBase32: string, rawCode: string, windowSteps = 1): boolean {
  const code = String(rawCode || '').replace(/\D+/g, '');
  if (code.length !== 6) return false;
  const codeBuf = Buffer.from(code, 'utf8');
  for (let offset = -windowSteps; offset <= windowSteps; offset++) {
    const expected = Buffer.from(computeTotpCode(secretBase32, offset), 'utf8');
    if (expected.length === codeBuf.length && crypto.timingSafeEqual(expected, codeBuf)) {
      return true;
    }
  }
  return false;
}

export function buildOtpAuthUri(secretBase32: string, email: string, issuer = 'vDesk'): string {
  const label = encodeURIComponent(`${issuer}:${email.trim().toLowerCase()}`);
  const iss = encodeURIComponent(issuer);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secretBase32)}&issuer=${iss}&algorithm=SHA1&digits=6&period=30`;
}

export async function generateQrDataUrl(text: string): Promise<string> {
  return QRCode.toDataURL(text, {
    width: 220,
    margin: 1,
    color: { dark: '#0C0E13', light: '#FFFFFF' },
  });
}

export function hashRecoveryCode(rawCode: string): string {
  const normalized = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(`vdesk-recovery:${normalized}`).digest('hex');
}

export function generateRecoveryCodes(count = 8): { plainCodes: string[]; hashes: string[] } {
  const plainCodes: string[] = [];
  const hashes: string[] = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(5).toString('hex').toUpperCase();
    const formatted = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    plainCodes.push(formatted);
    hashes.push(hashRecoveryCode(formatted));
  }
  return { plainCodes, hashes };
}

export function consumeRecoveryCode(
  rawCode: string,
  hashesJson: string
): { valid: boolean; remainingHashes: string[] } {
  let hashes: string[] = [];
  try {
    const parsed = JSON.parse(hashesJson || '[]');
    if (Array.isArray(parsed)) hashes = parsed.map(String);
  } catch {
    hashes = [];
  }
  const candidate = Buffer.from(hashRecoveryCode(rawCode), 'hex');
  let matchIdx = -1;
  for (let i = 0; i < hashes.length; i++) {
    const stored = Buffer.from(hashes[i], 'hex');
    if (stored.length === candidate.length && crypto.timingSafeEqual(stored, candidate)) {
      matchIdx = i;
      break;
    }
  }
  if (matchIdx === -1) return { valid: false, remainingHashes: hashes };
  const remainingHashes = [...hashes.slice(0, matchIdx), ...hashes.slice(matchIdx + 1)];
  return { valid: true, remainingHashes };
}

interface LimiterEntry {
  failures: number[];
  blockedUntil: number;
}

export class SlidingRateLimiter {
  private readonly entries = new Map<string, LimiterEntry>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly blockMs: number;

  constructor(maxFailures = 5, windowMs = 5 * 60_000, blockMs = 15 * 60_000) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.blockMs = blockMs;
  }

  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const entry = this.entries.get(key);
    if (!entry) return { allowed: true, retryAfterSec: 0 };
    if (entry.blockedUntil > now) {
      return { allowed: false, retryAfterSec: Math.ceil((entry.blockedUntil - now) / 1000) };
    }
    entry.failures = entry.failures.filter((ts) => now - ts < this.windowMs);
    if (entry.failures.length === 0) {
      this.entries.delete(key);
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  recordFailure(key: string): { blocked: boolean; retryAfterSec: number } {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { failures: [], blockedUntil: 0 };
      this.entries.set(key, entry);
    }
    entry.failures = entry.failures.filter((ts) => now - ts < this.windowMs);
    entry.failures.push(now);
    if (entry.failures.length >= this.maxFailures) {
      entry.blockedUntil = now + this.blockMs;
      entry.failures = [];
      return { blocked: true, retryAfterSec: Math.ceil(this.blockMs / 1000) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  reset(key: string): void {
    this.entries.delete(key);
  }
}

export function escapeCsvCell(value: unknown): string {
  let str = String(value ?? '').replace(/\r?\n/g, ' ');
  // Guard against spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}
