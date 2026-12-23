import crypto from 'crypto';
import dgram from 'dgram';
import net from 'net';
import tls from 'tls';
import type { AlertRecord, AlertRuleConfig, MachineRecord } from '../shared/protocol.ts';
import { compareVersions } from './agent-update.ts';
import { getSetting, insertAuditLog, listAlerts, resolveAlertByKey, setSetting, upsertAlert } from './db.ts';

const ALERT_RULES_KEY = 'alert_rules';

export const DEFAULT_ALERT_RULES: AlertRuleConfig = {
  offlineMinutes: 30,
  businessHourStart: 8,
  businessHourEnd: 18,
  diskPctThreshold: 85,
  alertOutdated: true,
  alertUpdateFail: true,
  alertOnBackup: true,
};

export function normalizeMac(raw: string | undefined | null): string | null {
  const hex = String(raw || '').replace(/[^a-fA-F0-9]/g, '').toUpperCase();
  if (hex.length !== 12 || /^0+$/.test(hex) || /^F+$/.test(hex)) return null;
  return hex.match(/.{2}/g)!.join(':');
}

export function buildWolMagicPacket(mac: string): Buffer {
  const norm = normalizeMac(mac);
  if (!norm) throw new Error('Endereço MAC inválido para Wake-on-LAN.');
  const macBytes = Buffer.from(norm.replace(/:/g, ''), 'hex');
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export function getSlash24Prefix(ip: string | undefined | null): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  return `${m[1]}.${m[2]}.${m[3]}`;
}

export function getDirectedBroadcast(ip: string | undefined | null): string {
  const prefix = getSlash24Prefix(ip);
  return prefix ? `${prefix}.255` : '255.255.255.255';
}

export function isPrivateIpv4(ip: string | undefined | null): boolean {
  const s = String(ip || '').trim();
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(s);
}

export async function sendWolUdpPacket(mac: string, broadcastAddr = '255.255.255.255', port = 9): Promise<void> {
  const packet = buildWolMagicPacket(mac);
  await new Promise<void>((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.on('error', (err) => {
      try { sock.close(); } catch { /* ignore */ }
      reject(err);
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
        sock.send(packet, port, broadcastAddr, (err) => {
          try { sock.close(); } catch { /* ignore */ }
          if (err) reject(err);
          else resolve();
        });
      } catch (err) {
        try { sock.close(); } catch { /* ignore */ }
        reject(err);
      }
    });
  });
}

export function getAlertRules(): AlertRuleConfig {
  const raw = getSetting(ALERT_RULES_KEY);
  if (!raw) return { ...DEFAULT_ALERT_RULES };
  try {
    const p = JSON.parse(raw) as Partial<AlertRuleConfig>;
    return {
      offlineMinutes: Math.max(5, Math.min(1440, Math.round(Number(p.offlineMinutes ?? DEFAULT_ALERT_RULES.offlineMinutes)))),
      businessHourStart: Math.max(0, Math.min(23, Math.floor(Number(p.businessHourStart ?? DEFAULT_ALERT_RULES.businessHourStart)))),
      businessHourEnd: Math.max(0, Math.min(23, Math.floor(Number(p.businessHourEnd ?? DEFAULT_ALERT_RULES.businessHourEnd)))),
      diskPctThreshold: Math.max(50, Math.min(99, Math.round(Number(p.diskPctThreshold ?? DEFAULT_ALERT_RULES.diskPctThreshold)))),
      alertOutdated: p.alertOutdated !== false,
      alertUpdateFail: p.alertUpdateFail !== false,
      alertOnBackup: p.alertOnBackup !== false,
    };
  } catch {
    return { ...DEFAULT_ALERT_RULES };
  }
}

export function setAlertRules(input: Partial<AlertRuleConfig>): AlertRuleConfig {
  const cur = getAlertRules();
  const next: AlertRuleConfig = {
    offlineMinutes: Math.max(5, Math.min(1440, Math.round(Number(input.offlineMinutes ?? cur.offlineMinutes)))),
    businessHourStart: Math.max(0, Math.min(23, Math.floor(Number(input.businessHourStart ?? cur.businessHourStart)))),
    businessHourEnd: Math.max(0, Math.min(23, Math.floor(Number(input.businessHourEnd ?? cur.businessHourEnd)))),
    diskPctThreshold: Math.max(50, Math.min(99, Math.round(Number(input.diskPctThreshold ?? cur.diskPctThreshold)))),
    alertOutdated: typeof input.alertOutdated === 'boolean' ? input.alertOutdated : cur.alertOutdated,
    alertUpdateFail: typeof input.alertUpdateFail === 'boolean' ? input.alertUpdateFail : cur.alertUpdateFail,
    alertOnBackup: typeof input.alertOnBackup === 'boolean' ? input.alertOnBackup : cur.alertOnBackup,
  };
  setSetting(ALERT_RULES_KEY, JSON.stringify(next));
  return next;
}

export async function sendAlertEmailIfConfigured(subject: string, textBody: string): Promise<boolean> {
  const host = process.env.SMTP_HOST?.trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER?.trim() || '';
  const pass = process.env.SMTP_PASS || '';
  const from = process.env.SMTP_FROM?.trim();
  const to = process.env.SMTP_TO?.trim();
  if (!host || !from || !to) return false;

  const isImplicitTls = port === 465;
  return new Promise<boolean>((resolve) => {
    const socket = isImplicitTls
      ? tls.connect({ host, port, timeout: 8000 })
      : net.connect({ host, port, timeout: 8000 });
    let step = 0;
    let buf = '';
    const send = (line: string) => socket.write(`${line}\r\n`);
    const finish = (ok: boolean) => {
      try { socket.end(); } catch { /* ignore */ }
      resolve(ok);
    };
    socket.on('error', () => finish(false));
    socket.on('timeout', () => finish(false));
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (!buf.includes('\n')) return;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      const last = lines.filter(Boolean).pop() || '';
      const code = last.slice(0, 3);
      if (step === 0 && code === '220') {
        step = 1;
        send('EHLO vdesk.local');
      } else if (step === 1 && code === '250') {
        if (user && pass) {
          step = 2;
          send('AUTH LOGIN');
        } else {
          step = 5;
          send(`MAIL FROM:<${from}>`);
        }
      } else if (step === 2 && code === '334') {
        step = 3;
        send(Buffer.from(user).toString('base64'));
      } else if (step === 3 && code === '334') {
        step = 4;
        send(Buffer.from(pass).toString('base64'));
      } else if (step === 4 && code === '235') {
        step = 5;
        send(`MAIL FROM:<${from}>`);
      } else if (step === 5 && code === '250') {
        step = 6;
        send(`RCPT TO:<${to}>`);
      } else if (step === 6 && (code === '250' || code === '251')) {
        step = 7;
        send('DATA');
      } else if (step === 7 && code === '354') {
        step = 8;
        const safeSubj = subject.replace(/[\r\n]+/g, ' ');
        send(`From: ${from}\r\nTo: ${to}\r\nSubject: ${safeSubj}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${textBody}\r\n.`);
      } else if (step === 8 && code === '250') {
        send('QUIT');
        finish(true);
      } else if (code.startsWith('4') || code.startsWith('5')) {
        finish(false);
      }
    });
  });
}

function isBusinessHour(now: Date, startHour: number, endHour: number): boolean {
  const day = now.getDay();
  if (day === 0 || day === 6) return false;
  const h = now.getHours();
  if (startHour <= endHour) return h >= startHour && h < endHour;
  return h >= startHour || h < endHour;
}

export function evaluateFleetAlerts(
  machines: MachineRecord[],
  latestAgentVersion: string,
  now = new Date()
): AlertRecord[] {
  const rules = getAlertRules();
  const inBiz = isBusinessHour(now, rules.businessHourStart, rules.businessHourEnd);
  const activeAlerts: AlertRecord[] = [];

  for (const m of machines) {
    // 1. Offline during business hours
    const offlineKey = `offline:${m.id}`;
    const lastSeenMs = Date.parse(m.lastSeenAt || '') || 0;
    const offlineMin = Math.round((now.getTime() - lastSeenMs) / 60_000);
    if (m.status === 'offline' && inBiz && offlineMin >= rules.offlineMinutes) {
      const { created } = upsertAlert({
        dedupKey: offlineKey,
        machineId: m.id,
        machineHostname: m.hostname,
        kind: 'offline',
        severity: offlineMin >= rules.offlineMinutes * 3 ? 'critical' : 'warn',
        message: `Offline há ${offlineMin} min em horário comercial.`,
      });
      if (created) {
        insertAuditLog({
          id: crypto.randomUUID(),
          adminId: 'system',
          adminEmail: 'system@vdesk.local',
          adminName: 'Monitoramento',
          action: 'alert_offline_opened',
          machineId: m.id,
          machineHostname: m.hostname,
          details: `Offline há ${offlineMin} min`,
          ipAddress: '',
        });
        void sendAlertEmailIfConfigured(`[vDesk] ${m.hostname} offline`, `A estação ${m.hostname} está offline há ${offlineMin} min.`);
      }
    } else if (m.status !== 'offline') {
      resolveAlertByKey(offlineKey);
    }

    // 2. Low disk space
    const diskKey = `disk_low:${m.id}`;
    if (typeof m.diskUsedPct === 'number' && m.diskUsedPct >= rules.diskPctThreshold) {
      const freeInfo = typeof m.freeDiskGb === 'number' ? ` (${m.freeDiskGb.toFixed(1)} GB livres)` : '';
      const { created } = upsertAlert({
        dedupKey: diskKey,
        machineId: m.id,
        machineHostname: m.hostname,
        kind: 'disk_low',
        severity: m.diskUsedPct >= 95 ? 'critical' : 'warn',
        message: `Disco em ${Math.round(m.diskUsedPct)}% de uso${freeInfo}.`,
      });
      if (created) {
        void sendAlertEmailIfConfigured(`[vDesk] Disco cheio em ${m.hostname}`, `Disco em ${Math.round(m.diskUsedPct)}%${freeInfo}.`);
      }
    } else if (typeof m.diskUsedPct === 'number') {
      resolveAlertByKey(diskKey);
    }

    // 3. Outdated agent
    const updOutKey = `outdated:${m.id}`;
    if (rules.alertOutdated && latestAgentVersion && compareVersions(m.agentVersion, latestAgentVersion) < 0) {
      upsertAlert({
        dedupKey: updOutKey,
        machineId: m.id,
        machineHostname: m.hostname,
        kind: 'outdated',
        severity: 'warn',
        message: `Agente v${m.agentVersion} desatualizado (atual: v${latestAgentVersion}).`,
      });
    } else {
      resolveAlertByKey(updOutKey);
    }

    // 4. Update failure or rollback
    const failKey = `update_failed:${m.id}`;
    if (rules.alertUpdateFail && (m.updateStatus === 'failed' || m.updateStatus === 'rollback')) {
      upsertAlert({
        dedupKey: failKey,
        machineId: m.id,
        machineHostname: m.hostname,
        kind: 'update_failed',
        severity: 'critical',
        message: m.updateMessage || `Status de atualização: ${m.updateStatus}.`,
      });
    } else if (m.updateStatus === 'ok' || !rules.alertUpdateFail) {
      resolveAlertByKey(failKey);
    }

    // 5. Connected to backup server (failover)
    const bakKey = `on_backup:${m.id}`;
    if (rules.alertOnBackup && m.status !== 'offline' && m.serverRole === 'backup') {
      upsertAlert({
        dedupKey: bakKey,
        machineId: m.id,
        machineHostname: m.hostname,
        kind: 'on_backup',
        severity: 'warn',
        message: `Conectada ao servidor reserva (${m.connectedServerUrl || 'backup'}).`,
      });
    } else {
      resolveAlertByKey(bakKey);
    }
  }

  for (const a of listAlerts(false)) activeAlerts.push(a);
  return activeAlerts;
}
