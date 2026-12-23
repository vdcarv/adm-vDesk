import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { AgentUpdateWindowConfig } from '../shared/protocol.ts';
import { getCompiledAgentBundle } from './agent-bundle.ts';
import { DATA_DIR, getSetting, setSetting } from './db.ts';

const AGENT_SRC_PATH = path.resolve(process.cwd(), 'agent/vdesk-agent.ts');
const SIGNING_KEY_PATH = path.join(DATA_DIR, '.agent-signing-key.pem');
const WINDOW_SETTING_KEY = 'agent_update_window';

function readAgentVersionFromSource(): string {
  try {
    const src = fs.readFileSync(AGENT_SRC_PATH, 'utf8');
    const match = /const AGENT_VERSION = '([^']+)'/.exec(src);
    if (match?.[1]) return match[1];
  } catch {
    // fallback below
  }
  return '2.2.0';
}

export function getLatestAgentVersion(): string {
  return readAgentVersionFromSource();
}

export function compareVersions(a: string, b: string): number {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va < vb) return -1;
    if (va > vb) return 1;
  }
  return 0;
}

export function isAgentOutdated(agentVersion: string): boolean {
  return compareVersions(agentVersion, getLatestAgentVersion()) < 0;
}

interface SigningKeyPair {
  privateKey: crypto.KeyObject;
  publicKeyPem: string;
}

let cachedKeyPair: SigningKeyPair | null = null;

function getSigningKeyPair(): SigningKeyPair {
  if (cachedKeyPair) return cachedKeyPair;
  if (fs.existsSync(SIGNING_KEY_PATH)) {
    try {
      const privPem = fs.readFileSync(SIGNING_KEY_PATH, 'utf8');
      const privateKey = crypto.createPrivateKey(privPem);
      const publicKey = crypto.createPublicKey(privateKey);
      const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      cachedKeyPair = { privateKey, publicKeyPem };
      return cachedKeyPair;
    } catch {
      // regenerate below if corrupted
    }
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  try {
    fs.writeFileSync(SIGNING_KEY_PATH, privPem, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // keep in memory if read-only fs
  }
  cachedKeyPair = { privateKey, publicKeyPem };
  return cachedKeyPair;
}

let cachedBundleInfo: {
  version: string;
  bundle: string;
  bundleBuffer: Buffer;
  sha256: string;
  signature: string;
  publicKeyPem: string;
} | null = null;

export async function getSignedAgentBundle() {
  const version = getLatestAgentVersion();
  if (cachedBundleInfo && cachedBundleInfo.version === version) {
    return cachedBundleInfo;
  }
  const bundle = await getCompiledAgentBundle();
  const bundleBuffer = Buffer.from(bundle, 'utf8');
  const sha256 = crypto.createHash('sha256').update(bundleBuffer).digest('hex');
  const { privateKey, publicKeyPem } = getSigningKeyPair();
  const signature = crypto.sign(null, bundleBuffer, privateKey).toString('base64');
  cachedBundleInfo = { version, bundle, bundleBuffer, sha256, signature, publicKeyPem };
  return cachedBundleInfo;
}

export async function getAgentUpdateManifest() {
  const info = await getSignedAgentBundle();
  return {
    version: info.version,
    sha256: info.sha256,
    signature: info.signature,
    publicKeyPem: info.publicKeyPem,
    size: info.bundleBuffer.length,
    downloadPath: '/api/agent/update-bundle',
    minProtocolVersion: 1,
    serverProtocolVersion: 2,
    window: getUpdateWindowConfig(),
  };
}

export function getUpdateWindowConfig(): AgentUpdateWindowConfig {
  const raw = getSetting(WINDOW_SETTING_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<AgentUpdateWindowConfig>;
      return {
        enabled: Boolean(parsed.enabled),
        startHour: Math.max(0, Math.min(23, Math.floor(Number(parsed.startHour ?? 2)))),
        endHour: Math.max(0, Math.min(23, Math.floor(Number(parsed.endHour ?? 5)))),
      };
    } catch {
      // default below
    }
  }
  return { enabled: false, startHour: 2, endHour: 5 };
}

export function setUpdateWindowConfig(cfg: AgentUpdateWindowConfig): AgentUpdateWindowConfig {
  const clean: AgentUpdateWindowConfig = {
    enabled: Boolean(cfg.enabled),
    startHour: Math.max(0, Math.min(23, Math.floor(Number(cfg.startHour ?? 2)))),
    endHour: Math.max(0, Math.min(23, Math.floor(Number(cfg.endHour ?? 5)))),
  };
  setSetting(WINDOW_SETTING_KEY, JSON.stringify(clean));
  return clean;
}

export function isInsideUpdateWindow(now = new Date()): boolean {
  const cfg = getUpdateWindowConfig();
  if (!cfg.enabled) return true;
  const h = now.getHours();
  if (cfg.startHour <= cfg.endHour) {
    return h >= cfg.startHour && h < cfg.endHour;
  }
  // Overnight window (e.g., 22 -> 05)
  return h >= cfg.startHour || h < cfg.endHour;
}

function getUpdateTokenSecret(): Buffer {
  const envSecret = process.env.SESSION_SECRET?.trim();
  if (envSecret) {
    return crypto.createHash('sha256').update(`vdesk-agent-update:${envSecret}`).digest();
  }
  const secretFile = path.join(DATA_DIR, '.session-secret');
  if (fs.existsSync(secretFile)) {
    const fileSec = fs.readFileSync(secretFile, 'utf8').trim();
    if (fileSec) {
      return crypto.createHash('sha256').update(`vdesk-agent-update:${fileSec}`).digest();
    }
  }
  return crypto.createHash('sha256').update(getSigningKeyPair().publicKeyPem).digest();
}

export function issueAgentUpdateToken(machineId: string, version: string, ttlMs = 15 * 60 * 1000): string {
  const payload = Buffer.from(
    JSON.stringify({ m: machineId, v: version, exp: Date.now() + ttlMs }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', getUpdateTokenSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAgentUpdateToken(token: string | undefined | null): { machineId: string; version: string } | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', getUpdateTokenSecret()).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      m?: string;
      v?: string;
      exp?: number;
    };
    if (!parsed.m || !parsed.v || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    return { machineId: parsed.m, version: parsed.v };
  } catch {
    return null;
  }
}
