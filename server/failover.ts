import type { FailoverConfig } from '../shared/protocol.ts';
import { getSetting, setSetting } from './db.ts';

const FAILOVER_SETTING_KEY = 'failover_config';

export const DEFAULT_FAILOVER_CONFIG: FailoverConfig = {
  backupServerUrls: [],
  failoverDelayMs: 30_000,
  primaryDwellMs: 60_000,
};

export function normalizeWsUrl(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
  if (!parsed.hostname) return null;
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/ws/agent';
  }
  return parsed.toString();
}

export function sanitizeFailoverConfig(input: Partial<FailoverConfig>): {
  config: FailoverConfig;
  invalidUrls: string[];
} {
  const invalidUrls: string[] = [];
  const seen = new Set<string>();
  const backupServerUrls: string[] = [];
  const rawList = Array.isArray(input.backupServerUrls) ? input.backupServerUrls : [];
  for (const raw of rawList) {
    const str = String(raw || '').trim();
    if (!str) continue;
    const norm = normalizeWsUrl(str);
    if (!norm) {
      invalidUrls.push(str);
      continue;
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      backupServerUrls.push(norm);
    }
  }
  const failoverDelayMs = Math.max(
    5_000,
    Math.min(10 * 60 * 1000, Math.round(Number(input.failoverDelayMs ?? DEFAULT_FAILOVER_CONFIG.failoverDelayMs) || 30_000))
  );
  const primaryDwellMs = Math.max(
    5_000,
    Math.min(15 * 60 * 1000, Math.round(Number(input.primaryDwellMs ?? DEFAULT_FAILOVER_CONFIG.primaryDwellMs) || 60_000))
  );
  return {
    config: {
      backupServerUrls: backupServerUrls.slice(0, 5),
      failoverDelayMs,
      primaryDwellMs,
    },
    invalidUrls,
  };
}

export function getFailoverConfig(): FailoverConfig {
  const raw = getSetting(FAILOVER_SETTING_KEY);
  if (!raw) return { ...DEFAULT_FAILOVER_CONFIG };
  try {
    const parsed = JSON.parse(raw) as Partial<FailoverConfig>;
    return sanitizeFailoverConfig(parsed).config;
  } catch {
    return { ...DEFAULT_FAILOVER_CONFIG };
  }
}

export function setFailoverConfig(input: Partial<FailoverConfig>): {
  config: FailoverConfig;
  invalidUrls: string[];
} {
  const { config, invalidUrls } = sanitizeFailoverConfig(input);
  if (invalidUrls.length === 0) {
    setSetting(FAILOVER_SETTING_KEY, JSON.stringify(config));
  }
  return { config, invalidUrls };
}
