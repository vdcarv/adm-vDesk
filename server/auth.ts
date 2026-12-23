import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import type { AdminUser } from '../shared/protocol.ts';
import {
  DATA_DIR,
  createAdmin,
  getAdminByEmail,
  getAdminById,
  getAdminCount,
  getSetting,
  setSetting,
  updateAdminLastLogin,
  findActiveEnrollmentKeyByHash,
} from './db.ts';

function resolveSigningSecret(): string {
  const fromEnv = process.env.SESSION_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const secretFile = path.join(DATA_DIR, '.session-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const saved = fs.readFileSync(secretFile, 'utf8').trim();
      if (saved.length >= 32) return saved;
    }
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

const SIGNING_SECRET = resolveSigningSecret();
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export interface AuthenticatedRequest extends Request {
  admin?: AdminUser;
}

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return { hash: derived, salt };
}

export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function hashEnrollmentKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey.trim()).digest('hex');
}

export function verifyAgentEnrollmentKey(rawKey: string): { valid: boolean; groupName?: string } {
  if (!rawKey || typeof rawKey !== 'string') return { valid: false };
  const trimmed = rawKey.trim();

  const envKey = process.env.AGENT_ENROLLMENT_KEY?.trim();
  if (envKey) {
    const a = Buffer.from(trimmed);
    const b = Buffer.from(envKey);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return { valid: true, groupName: 'Matriz — Administrativo' };
    }
  }

  const keyHash = hashEnrollmentKey(trimmed);
  const found = findActiveEnrollmentKeyByHash(keyHash);
  if (found) {
    return { valid: true, groupName: found.groupName };
  }
  return { valid: false };
}

interface TokenPayload {
  sub: string;
  email: string;
  name: string;
  role: 'admin';
  iat: number;
  exp: number;
}

export function issueAdminToken(admin: AdminUser): string {
  const payload: TokenPayload = {
    sub: admin.id,
    email: admin.email,
    name: admin.name,
    role: 'admin',
    iat: Date.now(),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function issuePending2faToken(adminId: string, email: string, ttlMs = 5 * 60 * 1000): string {
  const payload = Buffer.from(
    JSON.stringify({ sub: adminId, email, purpose: '2fa_pending', exp: Date.now() + ttlMs }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyPending2faToken(token: string | undefined | null): { adminId: string; email: string } | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      email?: string;
      purpose?: string;
      exp?: number;
    };
    if (parsed.purpose !== '2fa_pending' || !parsed.sub || !parsed.email || !parsed.exp || parsed.exp < Date.now()) {
      return null;
    }
    return { adminId: parsed.sub, email: parsed.email };
  } catch {
    return null;
  }
}

export function isRequire2faAllEnabled(): boolean {
  return getSetting('require_2fa_all') === '1';
}

export function setRequire2faAllEnabled(enabled: boolean): boolean {
  setSetting('require_2fa_all', enabled ? '1' : '0');
  return enabled;
}

export function getAuditRetentionDays(): number {
  const raw = Number(getSetting('audit_retention_days') || 90);
  return Math.max(7, Math.min(3650, Number.isFinite(raw) ? Math.floor(raw) : 90));
}

export function setAuditRetentionDays(days: number): number {
  const clean = Math.max(7, Math.min(3650, Math.floor(Number(days) || 90)));
  setSetting('audit_retention_days', String(clean));
  return clean;
}

export function verifyAdminToken(token: string | undefined | null): AdminUser | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SIGNING_SECRET)
    .update(encoded)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as TokenPayload;
    if (payload.role !== 'admin' || !payload.sub || Date.now() > payload.exp) {
      return null;
    }

    if (payload.sub === 'env-master-admin') {
      return {
        id: 'env-master-admin',
        email: payload.email,
        name: payload.name,
        role: 'admin',
        active: true,
        createdAt: new Date(payload.iat).toISOString(),
        lastLoginAt: new Date(payload.iat).toISOString(),
      };
    }

    const admin = getAdminById(payload.sub);
    if (!admin || !admin.active) return null;
    return admin;
  } catch {
    return null;
  }
}

export function isSetupPasscodeRequired(): boolean {
  return getAdminCount() === 0 && Boolean(process.env.ADMIN_PASSCODE?.trim());
}

export function isEnrollmentKeyRequired(): boolean {
  return Boolean(process.env.AGENT_ENROLLMENT_KEY?.trim());
}

export function verifyAdminPasscode(rawPasscode: string): boolean {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  if (!envPasscode) return true;
  if (!rawPasscode || typeof rawPasscode !== 'string') return false;
  const passBuf = Buffer.from(rawPasscode.trim());
  const envBuf = Buffer.from(envPasscode);
  if (passBuf.length !== envBuf.length) return false;
  return crypto.timingSafeEqual(passBuf, envBuf);
}

export function isSetupRequired(): boolean {
  return getAdminCount() === 0;
}

export function authenticateAdminCredentials(email: string, password: string): AdminUser | null {
  const envPasscode = process.env.ADMIN_PASSCODE?.trim();
  if (envPasscode) {
    const passBuf = Buffer.from(password);
    const envBuf = Buffer.from(envPasscode);
    if (passBuf.length === envBuf.length && crypto.timingSafeEqual(passBuf, envBuf)) {
      const existing = getAdminByEmail(email);
      if (existing && existing.active) {
        updateAdminLastLogin(existing.id);
        return existing;
      }
      return {
        id: 'env-master-admin',
        email: email.trim().toLowerCase() || 'ti@empresa.com.br',
        name: 'Administrador de TI (Master)',
        role: 'admin',
        active: true,
        createdAt: new Date().toISOString(),
        lastLoginAt: new Date().toISOString(),
      };
    }
  }

  const record = getAdminByEmail(email);
  if (!record || !record.active) return null;
  const ok = verifyPassword(password, record.passwordSalt, record.passwordHash);
  if (!ok) return null;
  updateAdminLastLogin(record.id);
  return {
    id: record.id,
    email: record.email,
    name: record.name,
    role: 'admin',
    active: record.active,
    createdAt: record.createdAt,
    lastLoginAt: new Date().toISOString(),
  };
}

export class SetupAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupAuthorizationError';
  }
}

export function claimFirstAdmin(params: {
  email: string;
  name: string;
  password: string;
  passcode?: string;
}): AdminUser {
  if (!isSetupRequired()) {
    throw new Error('O administrador inicial já foi configurado.');
  }
  if (isSetupPasscodeRequired() && !verifyAdminPasscode(params.passcode || '')) {
    throw new SetupAuthorizationError(
      'Código de autorização inicial inválido. Informe o ADMIN_PASSCODE configurado no servidor.'
    );
  }
  const { hash, salt } = hashPassword(params.password);
  const admin = createAdmin({
    id: `adm-${crypto.randomUUID()}`,
    email: params.email,
    name: params.name,
    passwordHash: hash,
    passwordSalt: salt,
  });
  updateAdminLastLogin(admin.id);
  return admin;
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const admin = verifyAdminToken(token);
  if (!admin) {
    res.status(401).json({ error: 'Acesso restrito a Administradores de TI autenticados.' });
    return;
  }
  req.admin = admin;
  next();
}
