import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AdminUser,
  AgentUpdateStatus,
  AlertRecord,
  AuditLogFilter,
  AuditLogRecord,
  EnrollmentKeyRecord,
  GroupRecord,
  MachineRecord,
  MachineStatus,
  MonitorInfo,
} from '../shared/protocol.ts';

export const DATA_DIR = path.resolve(
  process.env.VDESK_DATA_DIR || process.env.DATA_DIR || path.join(process.cwd(), 'data')
);
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'vdesk.db');
export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS admins (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS machines (
    id TEXT PRIMARY KEY,
    access_code TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL,
    alias TEXT NOT NULL DEFAULT '',
    group_name TEXT NOT NULL DEFAULT 'Matriz — Administrativo',
    os TEXT NOT NULL DEFAULT 'Windows 11 Pro',
    arch TEXT NOT NULL DEFAULT 'x64',
    ip_address TEXT NOT NULL DEFAULT '0.0.0.0',
    windows_user TEXT NOT NULL DEFAULT '',
    agent_version TEXT NOT NULL DEFAULT '1.0.0',
    monitors_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'offline',
    locked INTEGER NOT NULL DEFAULT 0,
    require_consent INTEGER NOT NULL DEFAULT 0,
    last_seen_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS enrollment_keys (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    group_name TEXT NOT NULL DEFAULT 'Matriz — Administrativo',
    created_by TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    usage_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    admin_id TEXT NOT NULL,
    admin_email TEXT NOT NULL,
    admin_name TEXT NOT NULL,
    action TEXT NOT NULL,
    machine_id TEXT,
    machine_hostname TEXT,
    details TEXT NOT NULL DEFAULT '',
    ip_address TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS discovered_devices (
    ip_address TEXT PRIMARY KEY,
    mac_address TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL DEFAULT '',
    subnet TEXT NOT NULL DEFAULT '',
    open_ports_json TEXT NOT NULL DEFAULT '[]',
    discovery_source TEXT NOT NULL DEFAULT 'ARP/TCP',
    reachability TEXT NOT NULL DEFAULT 'online',
    last_discovered_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Migrate existing databases to include require_consent, access_code, and agent update columns safely
const safeAlter = (sql: string) => {
  try {
    db.exec(sql);
  } catch {
    // column already exists
  }
};
safeAlter(`ALTER TABLE machines ADD COLUMN require_consent INTEGER NOT NULL DEFAULT 0;`);
safeAlter(`ALTER TABLE machines ADD COLUMN access_code TEXT NOT NULL DEFAULT '';`);
safeAlter(`ALTER TABLE machines ADD COLUMN agent_update_status TEXT NOT NULL DEFAULT 'idle';`);
safeAlter(`ALTER TABLE machines ADD COLUMN agent_update_target TEXT NOT NULL DEFAULT '';`);
safeAlter(`ALTER TABLE machines ADD COLUMN agent_update_message TEXT NOT NULL DEFAULT '';`);
safeAlter(`ALTER TABLE machines ADD COLUMN agent_update_at TEXT;`);

// Ensure all machines start offline cleanly on server boot until agents reconnect
db.exec(`UPDATE machines SET status = 'offline' WHERE status != 'offline';`);

// Seed default vDesk organizational workstation groups if empty
const groupCount = db.prepare('SELECT COUNT(*) as c FROM groups').get() as { c: number };
if (groupCount.c === 0) {
  const now = new Date().toISOString();
  const insertGroup = db.prepare(
    'INSERT INTO groups (id, name, description, created_at) VALUES (?, ?, ?, ?)'
  );
  insertGroup.run('grp-matriz', 'Matriz — Administrativo', 'Financeiro, RH, Compras e Diretoria', now);
  insertGroup.run('grp-operacional', 'Operacional & Logística', 'Expedição, Frota, Almoxarifado e Portaria', now);
  insertGroup.run('grp-ti', 'TI & Infraestrutura', 'Servidores, Suporte Técnico e NOC', now);
  insertGroup.run('grp-filiais', 'Filiais & Unidades', 'Estações remotas das filiais', now);
}

interface AdminRow {
  id: string;
  email: string;
  name: string;
  role: string;
  password_hash: string;
  password_salt: string;
  active: number;
  created_at: string;
  last_login_at: string | null;
  totp_secret?: string | null;
  totp_enabled?: number;
  totp_recovery_hashes?: string | null;
}

interface MachineRow {
  id: string;
  access_code?: string;
  hostname: string;
  alias: string;
  group_name: string;
  os: string;
  arch: string;
  ip_address: string;
  windows_user: string;
  agent_version: string;
  monitors_json: string;
  status: string;
  locked: number;
  require_consent?: number;
  last_seen_at: string;
  created_at: string;
  agent_update_status?: string;
  agent_update_target?: string;
  agent_update_message?: string;
  agent_update_at?: string | null;
  mac_address?: string | null;
  free_disk_gb?: number | null;
  total_disk_gb?: number | null;
  disk_used_pct?: number | null;
  uptime_sec?: number | null;
}

export function normalizeAccessCode(raw: string): string {
  return String(raw || '').replace(/\D+/g, '');
}

export function formatAccessCode(code: string): string {
  const digits = normalizeAccessCode(code);
  if (digits.length === 9) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
  }
  return digits;
}

function generateUniqueAccessCode(): string {
  const checkStmt = db.prepare('SELECT 1 FROM machines WHERE access_code = ?');
  for (let attempt = 0; attempt < 40; attempt++) {
    const code = String(Math.floor(100000000 + Math.random() * 900000000));
    const exists = checkStmt.get(code);
    if (!exists) return code;
  }
  return String(Date.now()).slice(-9).padStart(9, '1');
}

// Ensure any pre-existing machines receive a unique 9-digit AnyDesk-style Access ID
const missingCodeRows = db
  .prepare("SELECT id FROM machines WHERE access_code IS NULL OR access_code = ''")
  .all() as unknown as Array<{ id: string }>;
for (const row of missingCodeRows) {
  db.prepare('UPDATE machines SET access_code = ? WHERE id = ?').run(generateUniqueAccessCode(), row.id);
}

// Safe Phase 5 migrations for admin TOTP 2FA columns
for (const sql of [
  "ALTER TABLE admins ADD COLUMN totp_secret TEXT",
  "ALTER TABLE admins ADD COLUMN totp_enabled INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE admins ADD COLUMN totp_recovery_hashes TEXT NOT NULL DEFAULT '[]'",
]) {
  try {
    db.exec(sql);
  } catch {
    // column already exists
  }
}

// Optional operator recovery escape hatch via environment variable
const reset2faEmail = process.env.VDESK_RESET_2FA_EMAIL?.trim().toLowerCase();
if (reset2faEmail) {
  const res = db
    .prepare("UPDATE admins SET totp_secret = NULL, totp_enabled = 0, totp_recovery_hashes = '[]' WHERE lower(email) = ?")
    .run(reset2faEmail);
  if (res.changes > 0) {
    console.log(`[vDesk security] 2FA reset via VDESK_RESET_2FA_EMAIL for ${reset2faEmail}`);
  }
}

function mapAdmin(row: AdminRow): AdminUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: 'admin',
    active: row.active === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    totpEnabled: row.totp_enabled === 1,
  };
}

export function getAdminTotpRecord(id: string): {
  secret: string | null;
  enabled: boolean;
  recoveryHashesJson: string;
} | null {
  const row = db
    .prepare('SELECT totp_secret, totp_enabled, totp_recovery_hashes FROM admins WHERE id = ?')
    .get(id) as { totp_secret?: string | null; totp_enabled?: number; totp_recovery_hashes?: string | null } | undefined;
  if (!row) return null;
  return {
    secret: row.totp_secret || null,
    enabled: row.totp_enabled === 1,
    recoveryHashesJson: row.totp_recovery_hashes || '[]',
  };
}

export function setAdminTotpConfig(
  id: string,
  secret: string | null,
  enabled: boolean,
  recoveryHashesJson: string
): void {
  db.prepare(
    'UPDATE admins SET totp_secret = ?, totp_enabled = ?, totp_recovery_hashes = ? WHERE id = ?'
  ).run(secret, enabled ? 1 : 0, recoveryHashesJson, id);
}

export function resetAdminTotp(id: string): boolean {
  const res = db
    .prepare("UPDATE admins SET totp_secret = NULL, totp_enabled = 0, totp_recovery_hashes = '[]' WHERE id = ?")
    .run(id);
  return res.changes > 0;
}

// Safe Phase 6 migrations for telemetry columns and alerts table
for (const sql of [
  'ALTER TABLE machines ADD COLUMN mac_address TEXT',
  'ALTER TABLE machines ADD COLUMN free_disk_gb REAL',
  'ALTER TABLE machines ADD COLUMN total_disk_gb REAL',
  'ALTER TABLE machines ADD COLUMN disk_used_pct REAL',
  'ALTER TABLE machines ADD COLUMN uptime_sec INTEGER',
  `CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    dedup_key TEXT NOT NULL UNIQUE,
    machine_id TEXT NOT NULL,
    machine_hostname TEXT NOT NULL,
    kind TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'warn',
    message TEXT NOT NULL,
    resolved INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  )`,
]) {
  try {
    db.exec(sql);
  } catch {
    // already exists
  }
}

function mapMachine(row: MachineRow): MachineRecord {
  let monitors: MonitorInfo[] = [];
  try {
    monitors = JSON.parse(row.monitors_json || '[]') as MonitorInfo[];
  } catch {
    monitors = [];
  }
  return {
    id: row.id,
    accessCode: row.access_code || '',
    hostname: row.hostname,
    alias: row.alias,
    groupName: row.group_name,
    os: row.os,
    arch: row.arch,
    ipAddress: row.ip_address,
    windowsUser: row.windows_user,
    agentVersion: row.agent_version,
    monitors,
    status: row.status as MachineStatus,
    locked: row.locked === 1,
    requireConsent: row.require_consent === 1,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updateStatus: (row.agent_update_status as AgentUpdateStatus) || 'idle',
    updateTargetVersion: row.agent_update_target || null,
    updateMessage: row.agent_update_message || null,
    updateUpdatedAt: row.agent_update_at || null,
    macAddress: row.mac_address || null,
    freeDiskGb: typeof row.free_disk_gb === 'number' ? row.free_disk_gb : null,
    totalDiskGb: typeof row.total_disk_gb === 'number' ? row.total_disk_gb : null,
    diskUsedPct: typeof row.disk_used_pct === 'number' ? row.disk_used_pct : null,
    uptimeSec: typeof row.uptime_sec === 'number' ? row.uptime_sec : null,
  };
}

export function updateMachineTelemetry(
  id: string,
  telemetry: {
    macAddress?: string | null;
    freeDiskGb?: number | null;
    totalDiskGb?: number | null;
    diskUsedPct?: number | null;
    uptimeSec?: number | null;
  }
): void {
  const mac = telemetry.macAddress && telemetry.macAddress.trim() ? telemetry.macAddress.trim().toUpperCase() : null;
  const freeDisk = typeof telemetry.freeDiskGb === 'number' && Number.isFinite(telemetry.freeDiskGb) ? telemetry.freeDiskGb : null;
  const totalDisk = typeof telemetry.totalDiskGb === 'number' && Number.isFinite(telemetry.totalDiskGb) ? telemetry.totalDiskGb : null;
  const diskPct = typeof telemetry.diskUsedPct === 'number' && Number.isFinite(telemetry.diskUsedPct) ? telemetry.diskUsedPct : null;
  const uptime = typeof telemetry.uptimeSec === 'number' && Number.isFinite(telemetry.uptimeSec) ? Math.max(0, Math.floor(telemetry.uptimeSec)) : null;
  db.prepare(
    `UPDATE machines
     SET mac_address = COALESCE(?, mac_address),
         free_disk_gb = COALESCE(?, free_disk_gb),
         total_disk_gb = COALESCE(?, total_disk_gb),
         disk_used_pct = COALESCE(?, disk_used_pct),
         uptime_sec = COALESCE(?, uptime_sec)
     WHERE id = ?`
  ).run(mac, freeDisk, totalDisk, diskPct, uptime, id);
}

export function upsertAlert(params: {
  dedupKey: string;
  machineId: string;
  machineHostname: string;
  kind: AlertRecord['kind'];
  severity: AlertRecord['severity'];
  message: string;
}): { created: boolean } {
  const existing = db
    .prepare('SELECT id, resolved FROM alerts WHERE dedup_key = ?')
    .get(params.dedupKey) as { id: string; resolved: number } | undefined;
  const now = new Date().toISOString();
  if (!existing) {
    db.prepare(
      `INSERT INTO alerts (id, dedup_key, machine_id, machine_hostname, kind, severity, message, resolved, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL)`
    ).run(
      `alt-${crypto.randomUUID().slice(0, 12)}`,
      params.dedupKey,
      params.machineId,
      params.machineHostname,
      params.kind,
      params.severity,
      params.message,
      now
    );
    return { created: true };
  }
  if (existing.resolved === 1) {
    db.prepare(
      'UPDATE alerts SET severity = ?, message = ?, resolved = 0, created_at = ?, resolved_at = NULL WHERE id = ?'
    ).run(params.severity, params.message, now, existing.id);
    return { created: true };
  }
  db.prepare('UPDATE alerts SET severity = ?, message = ?, machine_hostname = ? WHERE id = ?').run(
    params.severity,
    params.message,
    params.machineHostname,
    existing.id
  );
  return { created: false };
}

export function resolveAlertByKey(dedupKey: string): void {
  db.prepare('UPDATE alerts SET resolved = 1, resolved_at = ? WHERE dedup_key = ? AND resolved = 0').run(
    new Date().toISOString(),
    dedupKey
  );
}

export function listAlerts(includeResolved = false): AlertRecord[] {
  const sql = includeResolved
    ? 'SELECT * FROM alerts ORDER BY resolved ASC, created_at DESC LIMIT 200'
    : 'SELECT * FROM alerts WHERE resolved = 0 ORDER BY created_at DESC LIMIT 200';
  const rows = db.prepare(sql).all() as unknown as Array<{
    id: string;
    machine_id: string;
    machine_hostname: string;
    kind: AlertRecord['kind'];
    severity: AlertRecord['severity'];
    message: string;
    resolved: number;
    created_at: string;
    resolved_at: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    machineId: r.machine_id,
    machineHostname: r.machine_hostname,
    kind: r.kind,
    severity: r.severity,
    message: r.message,
    resolved: r.resolved === 1,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  }));
}

export function getAdminCount(): number {
  const row = db.prepare('SELECT COUNT(*) as c FROM admins').get() as { c: number };
  return row.c;
}

export function getAdminByEmail(email: string): (AdminUser & { passwordHash: string; passwordSalt: string }) | null {
  const row = db
    .prepare('SELECT * FROM admins WHERE lower(email) = lower(?)')
    .get(email.trim()) as AdminRow | undefined;
  if (!row) return null;
  return {
    ...mapAdmin(row),
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
  };
}

export function getAdminById(id: string): AdminUser | null {
  const row = db.prepare('SELECT * FROM admins WHERE id = ?').get(id) as AdminRow | undefined;
  return row ? mapAdmin(row) : null;
}

export function listAdmins(): AdminUser[] {
  const rows = db.prepare('SELECT * FROM admins ORDER BY created_at ASC').all() as unknown as AdminRow[];
  return rows.map(mapAdmin);
}

export function createAdmin(params: {
  id: string;
  email: string;
  name: string;
  passwordHash: string;
  passwordSalt: string;
}): AdminUser {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO admins (id, email, name, role, password_hash, password_salt, active, created_at, last_login_at)
     VALUES (?, ?, ?, 'admin', ?, ?, 1, ?, NULL)`
  ).run(params.id, params.email.trim().toLowerCase(), params.name.trim(), params.passwordHash, params.passwordSalt, now);
  return getAdminById(params.id)!;
}

export function updateAdminLastLogin(id: string): void {
  db.prepare('UPDATE admins SET last_login_at = ? WHERE id = ?').run(new Date().toISOString(), id);
}

export function setAdminActive(id: string, active: boolean): AdminUser | null {
  db.prepare('UPDATE admins SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
  return getAdminById(id);
}

export function listGroups(): GroupRecord[] {
  const rows = db.prepare('SELECT * FROM groups ORDER BY name ASC').all() as unknown as Array<{
    id: string;
    name: string;
    description: string;
    created_at: string;
  }>;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    createdAt: r.created_at,
  }));
}

export function createGroup(id: string, name: string, description: string): GroupRecord {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO groups (id, name, description, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    name.trim(),
    description.trim(),
    now
  );
  return { id, name: name.trim(), description: description.trim(), createdAt: now };
}

export function listMachines(): MachineRecord[] {
  const rows = db
    .prepare('SELECT * FROM machines ORDER BY CASE WHEN status = \'offline\' THEN 1 ELSE 0 END, hostname ASC')
    .all() as unknown as MachineRow[];
  return rows.map(mapMachine);
}

export function getMachineById(id: string): MachineRecord | null {
  const row = db.prepare('SELECT * FROM machines WHERE id = ?').get(id) as MachineRow | undefined;
  return row ? mapMachine(row) : null;
}

export function getMachineByAccessCode(rawCodeOrId: string): MachineRecord | null {
  const raw = String(rawCodeOrId || '').trim();
  if (!raw) return null;
  const digits = normalizeAccessCode(raw);
  if (digits.length === 9) {
    const byCode = db.prepare('SELECT * FROM machines WHERE access_code = ?').get(digits) as MachineRow | undefined;
    if (byCode) return mapMachine(byCode);
  }
  return getMachineById(raw);
}

export function upsertMachineFromAgent(input: {
  id: string;
  preferredAccessCode?: string;
  hostname: string;
  groupName?: string;
  os: string;
  arch: string;
  ipAddress: string;
  windowsUser: string;
  agentVersion: string;
  monitors: MonitorInfo[];
  status: MachineStatus;
  locked?: boolean;
}): MachineRecord {
  const now = new Date().toISOString();
  const existing = getMachineById(input.id);
  const monitorsJson = JSON.stringify(input.monitors || []);

  if (existing) {
    let accessCode = existing.accessCode;
    if (!accessCode) {
      const pref = normalizeAccessCode(input.preferredAccessCode || '');
      const conflict = pref.length === 9
        ? db.prepare('SELECT id FROM machines WHERE access_code = ? AND id != ?').get(pref, input.id)
        : true;
      accessCode = pref.length === 9 && !conflict ? pref : generateUniqueAccessCode();
    }
    db.prepare(
      `UPDATE machines
       SET access_code = ?, hostname = ?, os = ?, arch = ?, ip_address = ?, windows_user = ?, agent_version = ?,
           monitors_json = ?, status = ?, locked = ?, last_seen_at = ?
       WHERE id = ?`
    ).run(
      accessCode,
      input.hostname,
      input.os,
      input.arch,
      input.ipAddress,
      input.windowsUser,
      input.agentVersion,
      monitorsJson,
      input.status,
      input.locked !== undefined ? (input.locked ? 1 : 0) : existing.locked ? 1 : 0,
      now,
      input.id
    );
  } else {
    const pref = normalizeAccessCode(input.preferredAccessCode || '');
    const conflict = pref.length === 9
      ? db.prepare('SELECT id FROM machines WHERE access_code = ?').get(pref)
      : true;
    const accessCode = pref.length === 9 && !conflict ? pref : generateUniqueAccessCode();
    db.prepare(
      `INSERT INTO machines
       (id, access_code, hostname, alias, group_name, os, arch, ip_address, windows_user, agent_version, monitors_json, status, locked, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      input.id,
      accessCode,
      input.hostname,
      '',
      input.groupName || 'Matriz — Administrativo',
      input.os,
      input.arch,
      input.ipAddress,
      input.windowsUser,
      input.agentVersion,
      monitorsJson,
      input.status,
      input.locked ? 1 : 0,
      now,
      now
    );
  }
  return getMachineById(input.id)!;
}

export function updateMachineMetadata(
  id: string,
  updates: { alias?: string; groupName?: string; requireConsent?: boolean }
): MachineRecord | null {
  const existing = getMachineById(id);
  if (!existing) return null;
  db.prepare('UPDATE machines SET alias = ?, group_name = ?, require_consent = ? WHERE id = ?').run(
    updates.alias !== undefined ? updates.alias.trim() : existing.alias,
    updates.groupName !== undefined ? updates.groupName.trim() : existing.groupName,
    updates.requireConsent !== undefined ? (updates.requireConsent ? 1 : 0) : existing.requireConsent ? 1 : 0,
    id
  );
  return getMachineById(id);
}

export function setMachineStatus(id: string, status: MachineStatus, locked?: boolean): void {
  const now = new Date().toISOString();
  if (locked !== undefined) {
    db.prepare('UPDATE machines SET status = ?, locked = ?, last_seen_at = ? WHERE id = ?').run(
      status,
      locked ? 1 : 0,
      now,
      id
    );
  } else {
    db.prepare('UPDATE machines SET status = ?, last_seen_at = ? WHERE id = ?').run(status, now, id);
  }
}

export function setMachineUpdateStatus(
  id: string,
  status: AgentUpdateStatus,
  targetVersion = '',
  message = ''
): void {
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE machines
     SET agent_update_status = ?, agent_update_target = ?, agent_update_message = ?, agent_update_at = ?
     WHERE id = ?`
  ).run(status, targetVersion.slice(0, 40), message.slice(0, 400), now, id);
}

export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row ? row.value : null;
}

export function setSetting(key: string, value: string): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, now);
}

export function deleteMachine(id: string): boolean {
  const res = db.prepare('DELETE FROM machines WHERE id = ?').run(id);
  return res.changes > 0;
}

export function listEnrollmentKeys(): EnrollmentKeyRecord[] {
  const rows = db
    .prepare('SELECT * FROM enrollment_keys ORDER BY created_at DESC')
    .all() as unknown as Array<{
      id: string;
      label: string;
      key_prefix: string;
      group_name: string;
      created_by: string;
      active: number;
      usage_count: number;
      created_at: string;
    }>;
  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    keyPrefix: r.key_prefix,
    groupName: r.group_name,
    createdBy: r.created_by,
    active: r.active === 1,
    usageCount: r.usage_count,
    createdAt: r.created_at,
  }));
}

export function createEnrollmentKey(params: {
  id: string;
  label: string;
  keyHash: string;
  keyPrefix: string;
  groupName: string;
  createdBy: string;
}): EnrollmentKeyRecord {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO enrollment_keys (id, label, key_hash, key_prefix, group_name, created_by, active, usage_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`
  ).run(params.id, params.label.trim(), params.keyHash, params.keyPrefix, params.groupName, params.createdBy, now);
  return {
    id: params.id,
    label: params.label.trim(),
    keyPrefix: params.keyPrefix,
    groupName: params.groupName,
    createdBy: params.createdBy,
    active: true,
    usageCount: 0,
    createdAt: now,
  };
}

export function findActiveEnrollmentKeyByHash(keyHash: string): { id: string; groupName: string } | null {
  const row = db
    .prepare('SELECT id, group_name FROM enrollment_keys WHERE key_hash = ? AND active = 1')
    .get(keyHash) as { id: string; group_name: string } | undefined;
  if (!row) return null;
  db.prepare('UPDATE enrollment_keys SET usage_count = usage_count + 1 WHERE id = ?').run(row.id);
  return { id: row.id, groupName: row.group_name };
}

export function revokeEnrollmentKey(id: string): boolean {
  const res = db.prepare('UPDATE enrollment_keys SET active = 0 WHERE id = ?').run(id);
  return res.changes > 0;
}

export function insertAuditLog(entry: {
  id: string;
  adminId: string;
  adminEmail: string;
  adminName: string;
  action: string;
  machineId?: string | null;
  machineHostname?: string | null;
  details: string;
  ipAddress: string;
}): AuditLogRecord {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO audit_logs (id, admin_id, admin_email, admin_name, action, machine_id, machine_hostname, details, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entry.id,
    entry.adminId,
    entry.adminEmail,
    entry.adminName,
    entry.action,
    entry.machineId || null,
    entry.machineHostname || null,
    entry.details,
    entry.ipAddress,
    now
  );
  return {
    id: entry.id,
    adminId: entry.adminId,
    adminEmail: entry.adminEmail,
    adminName: entry.adminName,
    action: entry.action,
    machineId: entry.machineId || null,
    machineHostname: entry.machineHostname || null,
    details: entry.details,
    ipAddress: entry.ipAddress,
    createdAt: now,
  };
}

export function listAuditLogs(limit = 200): AuditLogRecord[] {
  return queryAuditLogs({ limit });
}

export function queryAuditLogs(filter: AuditLogFilter = {}): AuditLogRecord[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.from) {
    clauses.push('created_at >= ?');
    params.push(filter.from);
  }
  if (filter.to) {
    clauses.push('created_at <= ?');
    params.push(filter.to);
  }
  if (filter.adminId) {
    clauses.push('(admin_id = ? OR lower(admin_email) = lower(?))');
    params.push(filter.adminId, filter.adminId);
  }
  if (filter.machineId) {
    clauses.push('(machine_id = ? OR lower(COALESCE(machine_hostname, \'\')) LIKE lower(?))');
    params.push(filter.machineId, `%${filter.machineId}%`);
  }
  if (filter.action) {
    clauses.push('lower(action) LIKE lower(?)');
    params.push(`%${filter.action}%`);
  }

  const limit = Math.max(1, Math.min(5000, Number(filter.limit || 200)));
  params.push(limit);

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params) as unknown as Array<{
      id: string;
      admin_id: string;
      admin_email: string;
      admin_name: string;
      action: string;
      machine_id: string | null;
      machine_hostname: string | null;
      details: string;
      ip_address: string;
      created_at: string;
    }>;
  return rows.map((r) => ({
    id: r.id,
    adminId: r.admin_id,
    adminEmail: r.admin_email,
    adminName: r.admin_name,
    action: r.action,
    machineId: r.machine_id,
    machineHostname: r.machine_hostname,
    details: r.details,
    ipAddress: r.ip_address,
    createdAt: r.created_at,
  }));
}

export function pruneAuditLogs(retentionDays: number): number {
  const days = Math.max(7, Math.min(3650, Math.floor(retentionDays || 90)));
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const res = db.prepare('DELETE FROM audit_logs WHERE created_at < ?').run(cutoff);
  return Number(res.changes);
}

export interface StoredNetworkDevice {
  ipAddress: string;
  macAddress: string;
  hostname: string;
  subnet: string;
  openPorts: number[];
  discoverySource: string;
  reachability: 'online' | 'arp_cached';
  lastDiscoveredAt: string;
}

export function upsertDiscoveredDevices(devices: StoredNetworkDevice[]): void {
  const stmt = db.prepare(
    `INSERT INTO discovered_devices
     (ip_address, mac_address, hostname, subnet, open_ports_json, discovery_source, reachability, last_discovered_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ip_address) DO UPDATE SET
       mac_address = CASE WHEN excluded.mac_address != '' THEN excluded.mac_address ELSE discovered_devices.mac_address END,
       hostname = CASE WHEN excluded.hostname != '' THEN excluded.hostname ELSE discovered_devices.hostname END,
       subnet = excluded.subnet,
       open_ports_json = excluded.open_ports_json,
       discovery_source = excluded.discovery_source,
       reachability = excluded.reachability,
       last_discovered_at = excluded.last_discovered_at`
  );

  for (const d of devices) {
    stmt.run(
      d.ipAddress,
      d.macAddress,
      d.hostname,
      d.subnet,
      JSON.stringify(d.openPorts),
      d.discoverySource,
      d.reachability,
      d.lastDiscoveredAt
    );
  }
}

export function listDiscoveredDevices(): StoredNetworkDevice[] {
  const rows = db
    .prepare('SELECT * FROM discovered_devices ORDER BY last_discovered_at DESC, ip_address ASC')
    .all() as unknown as Array<{
      ip_address: string;
      mac_address: string;
      hostname: string;
      subnet: string;
      open_ports_json: string;
      discovery_source: string;
      reachability: string;
      last_discovered_at: string;
    }>;

  return rows.map((r) => {
    let openPorts: number[] = [];
    try {
      openPorts = JSON.parse(r.open_ports_json || '[]') as number[];
    } catch {
      openPorts = [];
    }
    return {
      ipAddress: r.ip_address,
      macAddress: r.mac_address,
      hostname: r.hostname,
      subnet: r.subnet,
      openPorts,
      discoverySource: r.discovery_source,
      reachability: r.reachability === 'online' ? 'online' : 'arp_cached',
      lastDiscoveredAt: r.last_discovered_at,
    };
  });
}

let dbClosed = false;

export function checkDatabaseHealth(): boolean {
  if (dbClosed) return false;
  try {
    const row = db.prepare('SELECT 1 as ok').get() as { ok: number } | undefined;
    return Boolean(row && row.ok === 1);
  } catch {
    return false;
  }
}

export function closeDatabaseGracefully(): void {
  if (dbClosed) return;
  dbClosed = true;
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch {
    // ignore checkpoint error during shutdown
  }
  try {
    db.close();
  } catch {
    // ignore close race
  }
}
