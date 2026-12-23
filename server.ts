import crypto from 'crypto';
import dotenv from 'dotenv';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { buildSelfContainedBatInstaller, getCompiledAgentBundle } from './server/agent-bundle.ts';
import {
  getAgentUpdateManifest,
  getLatestAgentVersion,
  getSignedAgentBundle,
  isAgentOutdated,
  setUpdateWindowConfig,
  verifyAgentUpdateToken,
} from './server/agent-update.ts';
import { buildAllInOneWindowsInstallerBat } from './server/full-installer.ts';
import {
  buildServerConfiguratorBat,
  buildWindowsExeGeneratorBat,
  compileWindowsExeOnServer,
} from './server/windows-exe-kit.ts';
import { buildTotalUninstallerBat } from './server/uninstaller.ts';
import {
  type AuthenticatedRequest,
  SetupAuthorizationError,
  authenticateAdminCredentials,
  claimFirstAdmin,
  getAuditRetentionDays,
  hashPassword,
  isEnrollmentKeyRequired,
  isRequire2faAllEnabled,
  isSetupPasscodeRequired,
  isSetupRequired,
  issueAdminToken,
  issuePending2faToken,
  requireAdmin,
  setAuditRetentionDays,
  setRequire2faAllEnabled,
  verifyAdminToken,
  verifyPending2faToken,
} from './server/auth.ts';
import {
  checkDatabaseHealth,
  closeDatabaseGracefully,
  createAdmin,
  createGroup,
  deleteMachine,
  getAdminByEmail,
  getAdminById,
  getAdminTotpRecord,
  insertAuditLog,
  listAdmins,
  listGroups,
  pruneAuditLogs,
  queryAuditLogs,
  resetAdminTotp,
  setAdminActive,
  setAdminTotpConfig,
  updateAdminLastLogin,
  updateMachineMetadata,
} from './server/db.ts';
import {
  SlidingRateLimiter,
  buildOtpAuthUri,
  consumeRecoveryCode,
  escapeCsvCell,
  generateQrDataUrl,
  generateRecoveryCodes,
  generateTotpSecret,
  verifyTotpToken,
} from './server/totp.ts';
import {
  evaluateFleetAlerts,
  getAlertRules,
  setAlertRules,
} from './server/alerts.ts';
import { getFailoverConfig, setFailoverConfig } from './server/failover.ts';
import { startLanBeacon, stopLanBeacon } from './server/lan-beacon.ts';
import { getMergedNetworkDevices, runNetworkDiscoveryScan } from './server/network-scanner.ts';
import {
  cancelPlaybookRun,
  createCustomPlaybook,
  createPlaybookRun,
  deleteCustomPlaybook,
  getDueScheduledPlaybookRunIds,
  getPlaybookById,
  getPlaybookRun,
  listPlaybookRuns,
  listPlaybooks,
  resolvePlaybookScript,
} from './server/playbooks.ts';
import {
  attachWebSocketHub,
  broadcastFailoverConfig,
  broadcastMachinesSnapshot,
  clearPlaybookRunTimers,
  closeWebSocketHub,
  dispatchAgentUpdate,
  dispatchPlaybookRun,
  getEnrichedMachineByAccessCode,
  getEnrichedMachines,
  sendWolViaPeerOrServer,
} from './server/ws-hub.ts';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0') {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  // Single-label Docker service hostnames (e.g. "vdesk") have no dot and are not public
  if (!host.includes('.') && !host.includes(':')) {
    return true;
  }
  // Unique-local / link-local IPv6
  if (/^(fc|fd|fe80:)/i.test(host)) {
    return true;
  }
  return false;
}

function getConfiguredHttpsAppUrl(): URL | null {
  const raw = String(process.env.APP_URL || '').trim();
  if (!raw || raw === 'MY_APP_URL') return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' && parsed.hostname) {
      return parsed;
    }
  } catch {
    // invalid APP_URL handled below
  }
  return null;
}

function resolvePublicUrls(req: express.Request): { panelUrl: string; wsUrl: string } {
  // When APP_URL is a valid https:// URL, it is the unconditional source of truth.
  // Forged x-forwarded-* or Host headers cannot poison installer URLs.
  const configuredHttps = getConfiguredHttpsAppUrl();
  if (configuredHttps) {
    if (isPrivateOrLoopbackHost(configuredHttps.hostname)) {
      throw new Error(
        `APP_URL inválida para instalador HTTPS (${configuredHttps.origin}): use um domínio público válido em vez de localhost ou IP interno.`
      );
    }
    return {
      panelUrl: configuredHttps.origin,
      wsUrl: `wss://${configuredHttps.host}/ws/agent`,
    };
  }

  const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const rawHost = fwdHost || String(req.headers.host || '').trim() || `localhost:${PORT}`;
  const isValidHost =
    /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost) ||
    /^\[[0-9a-fA-F:]+\](?::\d{1,5})?$/.test(rawHost);
  if (!isValidHost) {
    throw new Error('Cabeçalho Host inválido para gerar instalador.');
  }

  const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const isHttps = fwdProto === 'https' || req.secure;
  const hostnameOnly = rawHost.startsWith('[')
    ? rawHost.slice(1, rawHost.indexOf(']'))
    : rawHost.split(':')[0];

  if (isHttps && isPrivateOrLoopbackHost(hostnameOnly)) {
    throw new Error(
      'Não é possível gerar instalador HTTPS apontando para localhost ou IP interno. Defina APP_URL=https://seu-dominio no servidor.'
    );
  }

  return {
    panelUrl: `${isHttps ? 'https' : 'http'}://${rawHost}`,
    wsUrl: `${isHttps ? 'wss' : 'ws'}://${rawHost}/ws/agent`,
  };
}

// Health endpoint (verifies real SQLite accessibility without exposing sensitive info)
app.get('/api/health', (_req, res) => {
  if (!checkDatabaseHealth()) {
    res.status(503).json({ status: 'error', service: 'vDesk Server' });
    return;
  }
  res.json({ status: 'ok', service: 'vDesk Server' });
});

// Public Auth status & Login / First-Run Admin Claim
app.get('/api/auth/status', (req, res) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const admin = verifyAdminToken(token);
  res.json({
    needsSetup: isSetupRequired(),
    setupRequiresPasscode: isSetupPasscodeRequired(),
    enrollmentKeyRequired: isEnrollmentKeyRequired(),
    authenticated: Boolean(admin),
    admin: admin || null,
  });
});

const authLoginLimiter = new SlidingRateLimiter(5, 5 * 60_000, 15 * 60_000);
const authSetupLimiter = new SlidingRateLimiter(5, 10 * 60_000, 15 * 60_000);
const auth2faLimiter = new SlidingRateLimiter(5, 5 * 60_000, 15 * 60_000);

function getReqIp(req: express.Request): string {
  return String(req.ip || req.socket.remoteAddress || '');
}

// Run audit log retention pruning on boot and every 6 hours
function runAuditPruning(): void {
  try {
    const removed = pruneAuditLogs(getAuditRetentionDays());
    if (removed > 0) console.log(`[vDesk audit] Removed ${removed} expired audit log(s)`);
  } catch {
    // ignore
  }
}
runAuditPruning();
const auditPruneTimer = setInterval(runAuditPruning, 6 * 60 * 60 * 1000);
auditPruneTimer.unref?.();

app.post('/api/auth/setup', (req, res) => {
  const ip = getReqIp(req);
  const rl = authSetupLimiter.check(`setup:${ip}`);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.status(429).json({ error: `Muitas tentativas. Aguarde ${rl.retryAfterSec}s para tentar novamente.` });
    return;
  }
  try {
    if (!isSetupRequired()) {
      res.status(409).json({ error: 'O administrador inicial já foi configurado.' });
      return;
    }
    const { email, name, password, passcode } = req.body as {
      email?: string;
      name?: string;
      password?: string;
      passcode?: string;
    };
    if (!email || !name || !password || password.length < 8) {
      res.status(400).json({ error: 'Informe nome, e-mail corporativo e senha com mínimo de 8 caracteres.' });
      return;
    }
    const admin = claimFirstAdmin({ email, name, password, passcode });
    authSetupLimiter.reset(`setup:${ip}`);
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: admin.id,
      adminEmail: admin.email,
      adminName: admin.name,
      action: 'admin_setup_claimed',
      details: 'Administrador inicial configurado',
      ipAddress: ip,
    });
    const token = issueAdminToken(admin);
    res.json({ token, admin });
  } catch (err) {
    authSetupLimiter.recordFailure(`setup:${ip}`);
    if (err instanceof SetupAuthorizationError) {
      insertAuditLog({
        id: crypto.randomUUID(),
        adminId: 'anonymous',
        adminEmail: String(req.body?.email || ''),
        adminName: 'Desconhecido',
        action: 'admin_setup_denied',
        details: 'Código de autorização inicial inválido',
        ipAddress: ip,
      });
      res.status(403).json({ error: err.message });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : 'Falha na configuração inicial.' });
  }
});

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body as { email?: string; password?: string };
  if (!email || !password) {
    res.status(400).json({ error: 'E-mail e senha são obrigatórios.' });
    return;
  }
  const ip = getReqIp(req);
  const rlKey = `${ip}:${email.trim().toLowerCase()}`;
  const rl = authLoginLimiter.check(rlKey);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.status(429).json({
      error: `Muitas tentativas de login falharam. Tente novamente em ${rl.retryAfterSec}s.`,
    });
    return;
  }
  const admin = authenticateAdminCredentials(email, password);
  if (!admin) {
    const failed = authLoginLimiter.recordFailure(rlKey);
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: 'anonymous',
      adminEmail: email.trim().toLowerCase(),
      adminName: 'Falha de login',
      action: failed.blocked ? 'auth_login_locked' : 'auth_login_failed',
      details: failed.blocked ? `Bloqueio temporário de ${failed.retryAfterSec}s` : 'Credenciais inválidas',
      ipAddress: ip,
    });
    res.status(failed.blocked ? 429 : 401).json({
      error: failed.blocked
        ? `Conta temporariamente bloqueada por segurança (${failed.retryAfterSec}s).`
        : 'Credenciais inválidas ou conta sem permissão de Administrador de TI.',
    });
    return;
  }
  authLoginLimiter.reset(rlKey);

  // Check if admin has TOTP 2FA enabled
  const totpRec = admin.id !== 'env-master-admin' ? getAdminTotpRecord(admin.id) : null;
  if (totpRec?.enabled && totpRec.secret) {
    const pendingToken = issuePending2faToken(admin.id, admin.email);
    res.json({ requires2fa: true, pendingToken, email: admin.email });
    return;
  }

  insertAuditLog({
    id: crypto.randomUUID(),
    adminId: admin.id,
    adminEmail: admin.email,
    adminName: admin.name,
    action: 'auth_login_ok',
    details: 'Login efetuado sem 2FA',
    ipAddress: ip,
  });
  const token = issueAdminToken(admin);
  res.json({ token, admin, mustSetup2fa: isRequire2faAllEnabled() && !admin.totpEnabled && admin.id !== 'env-master-admin' });
});

app.post('/api/auth/2fa/verify', (req, res) => {
  const { pendingToken, code } = req.body as { pendingToken?: string; code?: string };
  if (!pendingToken || !code) {
    res.status(400).json({ error: 'Token pendente e código de verificação são obrigatórios.' });
    return;
  }
  const ip = getReqIp(req);
  const pending = verifyPending2faToken(pendingToken);
  if (!pending) {
    res.status(401).json({ error: 'Desafio 2FA expirado ou inválido. Faça login novamente.' });
    return;
  }
  const rlKey = `2fa:${ip}:${pending.adminId}`;
  const rl = auth2faLimiter.check(rlKey);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfterSec));
    res.status(429).json({ error: `Muitas tentativas de 2FA. Aguarde ${rl.retryAfterSec}s.` });
    return;
  }
  const admin = getAdminById(pending.adminId);
  const totpRec = getAdminTotpRecord(pending.adminId);
  if (!admin || !admin.active || !totpRec?.enabled || !totpRec.secret) {
    res.status(401).json({ error: 'Conta ou configuração 2FA inválida.' });
    return;
  }

  let verifiedMethod = '';
  if (verifyTotpToken(totpRec.secret, code)) {
    verifiedMethod = 'totp';
  } else {
    const recRes = consumeRecoveryCode(code, totpRec.recoveryHashesJson);
    if (recRes.valid) {
      verifiedMethod = 'recovery_code';
      setAdminTotpConfig(admin.id, totpRec.secret, true, JSON.stringify(recRes.remainingHashes));
    }
  }

  if (!verifiedMethod) {
    const failed = auth2faLimiter.recordFailure(rlKey);
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: admin.id,
      adminEmail: admin.email,
      adminName: admin.name,
      action: 'auth_2fa_failed',
      details: failed.blocked ? `Bloqueio temporário ${failed.retryAfterSec}s` : 'Código TOTP/recuperação inválido',
      ipAddress: ip,
    });
    res.status(failed.blocked ? 429 : 401).json({
      error: failed.blocked
        ? `Muitas tentativas de 2FA falharam. Aguarde ${failed.retryAfterSec}s.`
        : 'Código 2FA ou código de recuperação inválido.',
    });
    return;
  }

  auth2faLimiter.reset(rlKey);
  updateAdminLastLogin(admin.id);
  insertAuditLog({
    id: crypto.randomUUID(),
    adminId: admin.id,
    adminEmail: admin.email,
    adminName: admin.name,
    action: verifiedMethod === 'recovery_code' ? 'auth_login_recovery_code' : 'auth_login_2fa_ok',
    details: verifiedMethod === 'recovery_code' ? 'Login via código de recuperação de uso único' : 'Login confirmado com 2FA TOTP',
    ipAddress: ip,
  });
  const token = issueAdminToken(admin);
  res.json({ token, admin, usedRecoveryCode: verifiedMethod === 'recovery_code' });
});

app.post('/api/auth/logout', requireAdmin, (req: AuthenticatedRequest, res) => {
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'auth_logout',
      details: 'Logout realizado pelo administrador',
      ipAddress: getReqIp(req),
    });
  }
  res.json({ ok: true });
});

app.post('/api/auth/2fa/setup', requireAdmin, async (req: AuthenticatedRequest, res) => {
  if (!req.admin || req.admin.id === 'env-master-admin') {
    res.status(400).json({ error: 'Conta master de ambiente não suporta enroll 2FA local.' });
    return;
  }
  const secret = generateTotpSecret();
  setAdminTotpConfig(req.admin.id, secret, false, '[]');
  const otpauthUri = buildOtpAuthUri(secret, req.admin.email, 'vDesk');
  const qrDataUrl = await generateQrDataUrl(otpauthUri);
  res.json({ secret, otpauthUri, qrDataUrl });
});

app.post('/api/auth/2fa/enable', requireAdmin, (req: AuthenticatedRequest, res) => {
  if (!req.admin || req.admin.id === 'env-master-admin') {
    res.status(400).json({ error: 'Conta inválida para 2FA.' });
    return;
  }
  const { code } = req.body as { code?: string };
  const rec = getAdminTotpRecord(req.admin.id);
  if (!rec?.secret) {
    res.status(400).json({ error: 'Inicie a configuração do 2FA antes de ativar.' });
    return;
  }
  if (!verifyTotpToken(rec.secret, String(code || ''))) {
    res.status(400).json({ error: 'Código de 6 dígitos inválido. Verifique o relógio do celular.' });
    return;
  }
  const { plainCodes, hashes } = generateRecoveryCodes(8);
  setAdminTotpConfig(req.admin.id, rec.secret, true, JSON.stringify(hashes));
  insertAuditLog({
    id: crypto.randomUUID(),
    adminId: req.admin.id,
    adminEmail: req.admin.email,
    adminName: req.admin.name,
    action: 'admin_2fa_enabled',
    details: '2FA TOTP ativado com 8 códigos de recuperação',
    ipAddress: getReqIp(req),
  });
  res.json({ ok: true, recoveryCodes: plainCodes });
});

app.post('/api/auth/2fa/disable', requireAdmin, (req: AuthenticatedRequest, res) => {
  if (!req.admin || req.admin.id === 'env-master-admin') {
    res.status(400).json({ error: 'Conta inválida para 2FA.' });
    return;
  }
  if (isRequire2faAllEnabled()) {
    res.status(400).json({ error: 'A política global exige 2FA ativo para todos os administradores.' });
    return;
  }
  const { code } = req.body as { code?: string };
  const rec = getAdminTotpRecord(req.admin.id);
  if (!rec?.enabled || !rec.secret || !verifyTotpToken(rec.secret, String(code || ''))) {
    res.status(400).json({ error: 'Informe um código TOTP válido para desativar o 2FA.' });
    return;
  }
  resetAdminTotp(req.admin.id);
  insertAuditLog({
    id: crypto.randomUUID(),
    adminId: req.admin.id,
    adminEmail: req.admin.email,
    adminName: req.admin.name,
    action: 'admin_2fa_disabled',
    details: '2FA TOTP desativado pelo próprio administrador',
    ipAddress: getReqIp(req),
  });
  res.json({ ok: true });
});

app.post('/api/admins/:id/reset-2fa', requireAdmin, (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  if (!req.admin) {
    res.status(401).json({ error: 'Não autenticado.' });
    return;
  }
  if (req.admin.id === id) {
    res.status(400).json({ error: 'Outro administrador precisa resetar seu 2FA ou use VDESK_RESET_2FA_EMAIL no servidor.' });
    return;
  }
  const target = getAdminById(id);
  if (!target) {
    res.status(404).json({ error: 'Administrador não encontrado.' });
    return;
  }
  resetAdminTotp(id);
  insertAuditLog({
    id: crypto.randomUUID(),
    adminId: req.admin.id,
    adminEmail: req.admin.email,
    adminName: req.admin.name,
    action: 'admin_2fa_reset',
    details: `2FA resetado para ${target.email}`,
    ipAddress: getReqIp(req),
  });
  res.json({ ok: true });
});

app.get('/api/settings/security', requireAdmin, (_req, res) => {
  res.json({
    require2faAll: isRequire2faAllEnabled(),
    auditRetentionDays: getAuditRetentionDays(),
  });
});

app.put('/api/settings/security', requireAdmin, (req: AuthenticatedRequest, res) => {
  const body = (req.body || {}) as { require2faAll?: boolean; auditRetentionDays?: number };
  const require2faAll =
    typeof body.require2faAll === 'boolean' ? setRequire2faAllEnabled(body.require2faAll) : isRequire2faAllEnabled();
  const auditRetentionDays =
    body.auditRetentionDays !== undefined ? setAuditRetentionDays(body.auditRetentionDays) : getAuditRetentionDays();
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'security_settings_updated',
      details: `require2faAll=${require2faAll}; auditRetentionDays=${auditRetentionDays}`,
      ipAddress: getReqIp(req),
    });
  }
  runAuditPruning();
  res.json({ require2faAll, auditRetentionDays });
});

app.get('/api/audit-logs', requireAdmin, (req, res) => {
  const logs = queryAuditLogs({
    from: typeof req.query.from === 'string' && req.query.from ? req.query.from : undefined,
    to: typeof req.query.to === 'string' && req.query.to ? req.query.to : undefined,
    adminId: typeof req.query.adminId === 'string' && req.query.adminId ? req.query.adminId : undefined,
    machineId: typeof req.query.machineId === 'string' && req.query.machineId ? req.query.machineId : undefined,
    action: typeof req.query.action === 'string' && req.query.action ? req.query.action : undefined,
    limit: req.query.limit ? Number(req.query.limit) : 300,
  });
  res.json({ logs });
});

app.get('/api/audit-logs/export', requireAdmin, (req, res) => {
  const logs = queryAuditLogs({
    from: typeof req.query.from === 'string' && req.query.from ? req.query.from : undefined,
    to: typeof req.query.to === 'string' && req.query.to ? req.query.to : undefined,
    adminId: typeof req.query.adminId === 'string' && req.query.adminId ? req.query.adminId : undefined,
    machineId: typeof req.query.machineId === 'string' && req.query.machineId ? req.query.machineId : undefined,
    action: typeof req.query.action === 'string' && req.query.action ? req.query.action : undefined,
    limit: 5000,
  });
  const header = ['data_utc', 'acao', 'admin_nome', 'admin_email', 'estacao_id', 'estacao_nome', 'ip', 'detalhes']
    .map(escapeCsvCell)
    .join(',');
  const lines = logs.map((l) =>
    [l.createdAt, l.action, l.adminName, l.adminEmail, l.machineId || '', l.machineHostname || '', l.ipAddress, l.details]
      .map(escapeCsvCell)
      .join(',')
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="vdesk-auditoria.csv"');
  res.send(`\uFEFF${[header, ...lines].join('\r\n')}`);
});

// Protected IT Admin Routes (strictly role === 'admin')
app.get('/api/machines', requireAdmin, (_req, res) => {
  res.json({ machines: getEnrichedMachines(), groups: listGroups() });
});

app.get('/api/machines/by-code/:code', requireAdmin, (req, res) => {
  const code = String(req.params.code || '').trim();
  if (!code) {
    res.status(400).json({ error: 'Informe o ID de acesso da estação.' });
    return;
  }
  const machine = getEnrichedMachineByAccessCode(code);
  if (!machine) {
    res.status(404).json({ error: 'Nenhuma estação encontrada com este ID de acesso.' });
    return;
  }
  res.json({ machine });
});

app.patch('/api/machines/:id', requireAdmin, (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const { alias, groupName, requireConsent } = req.body as {
    alias?: string;
    groupName?: string;
    requireConsent?: boolean;
  };
  const updated = updateMachineMetadata(id, { alias, groupName, requireConsent });
  if (!updated) {
    res.status(404).json({ error: 'Estação não encontrada.' });
    return;
  }
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'machine_updated',
      machineId: updated.id,
      machineHostname: updated.hostname,
      details: `alias=${updated.alias}; grupo=${updated.groupName}; consent=${updated.requireConsent}`,
      ipAddress: getReqIp(req),
    });
  }
  broadcastMachinesSnapshot();
  res.json({ machine: updated });
});

app.delete('/api/machines/:id', requireAdmin, (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const deleted = deleteMachine(id);
  if (!deleted) {
    res.status(404).json({ error: 'Estação não encontrada.' });
    return;
  }
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'machine_deleted',
      machineId: id,
      machineHostname: id,
      details: 'Estação removida do inventário',
      ipAddress: getReqIp(req),
    });
  }
  broadcastMachinesSnapshot();
  res.json({ ok: true });
});

// Phase 6: Wake-on-LAN & Fleet Alerts
app.post('/api/machines/:id/wol', requireAdmin, async (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const target = getEnrichedMachines().find((m) => m.id === id);
  if (!target) {
    res.status(404).json({ error: 'Estação não encontrada.' });
    return;
  }
  const result = await sendWolViaPeerOrServer(target);
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: result.ok ? 'wol_sent' : 'wol_failed',
      machineId: target.id,
      machineHostname: target.hostname,
      details: result.message,
      ipAddress: getReqIp(req),
    });
  }
  res.status(result.ok ? 200 : 422).json(result);
});

app.get('/api/alerts', requireAdmin, (_req, res) => {
  const alerts = evaluateFleetAlerts(getEnrichedMachines(), getLatestAgentVersion());
  res.json({ alerts, rules: getAlertRules() });
});

app.get('/api/settings/alerts', requireAdmin, (_req, res) => {
  res.json({ rules: getAlertRules() });
});

app.put('/api/settings/alerts', requireAdmin, (req: AuthenticatedRequest, res) => {
  const rules = setAlertRules(req.body || {});
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'alert_rules_updated',
      details: `offline=${rules.offlineMinutes}m; disk=${rules.diskPctThreshold}%; outdated=${rules.alertOutdated}; backup=${rules.alertOnBackup}`,
      ipAddress: getReqIp(req),
    });
  }
  res.json({ rules });
});

const alertEvalTimer = setInterval(() => {
  try {
    evaluateFleetAlerts(getEnrichedMachines(), getLatestAgentVersion());
  } catch {
    // ignore
  }
}, 60_000);
alertEvalTimer.unref?.();

// Phase 7: One-Click Remediation Playbooks
app.get('/api/playbooks', requireAdmin, (_req, res) => {
  res.json({ playbooks: listPlaybooks() });
});

app.post('/api/playbooks', requireAdmin, (req: AuthenticatedRequest, res) => {
  const body = (req.body || {}) as {
    name?: string;
    description?: string;
    script?: string;
    requiresElevation?: boolean;
    disruptive?: boolean;
    destructive?: boolean;
    timeoutSec?: number;
  };
  const name = String(body.name || '').trim();
  const script = String(body.script || '').trim();
  if (!name || name.length > 100) {
    res.status(400).json({ error: 'Informe um nome válido para o playbook (máx. 100 caracteres).' });
    return;
  }
  if (!script || script.length > 12000) {
    res.status(400).json({ error: 'Informe o script PowerShell (máx. 12.000 caracteres).' });
    return;
  }
  const playbook = createCustomPlaybook({
    name,
    description: body.description,
    script,
    requiresElevation: Boolean(body.requiresElevation),
    disruptive: Boolean(body.disruptive),
    destructive: Boolean(body.destructive),
    timeoutSec: body.timeoutSec,
    createdBy: req.admin?.email || 'admin',
  });
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'playbook_created',
      details: `Playbook customizado criado: ${playbook.name} (${playbook.id})`,
      ipAddress: getReqIp(req),
    });
  }
  res.status(201).json({ playbook });
});

app.delete('/api/playbooks/:id', requireAdmin, (req: AuthenticatedRequest, res) => {
  const id = String(req.params.id || '');
  if (id.startsWith('builtin-')) {
    res.status(400).json({ error: 'Playbooks nativos do sistema não podem ser removidos.' });
    return;
  }
  const deleted = deleteCustomPlaybook(id);
  if (!deleted) {
    res.status(404).json({ error: 'Playbook não encontrado.' });
    return;
  }
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'playbook_deleted',
      details: `Playbook customizado removido: ${id}`,
      ipAddress: getReqIp(req),
    });
  }
  res.json({ ok: true });
});

app.post('/api/playbooks/run', requireAdmin, (req: AuthenticatedRequest, res) => {
  if (!req.admin) {
    res.status(401).json({ error: 'Não autenticado.' });
    return;
  }
  const body = (req.body || {}) as {
    playbookId?: string;
    machineIds?: string[];
    groupName?: string;
    params?: Record<string, string | number>;
    scheduledFor?: string | null;
  };
  const playbook = getPlaybookById(String(body.playbookId || ''));
  if (!playbook) {
    res.status(404).json({ error: 'Playbook não encontrado.' });
    return;
  }

  const resolved = resolvePlaybookScript(playbook, body.params || {});
  if (resolved.error) {
    res.status(400).json({ error: resolved.error });
    return;
  }

  const allMachines = getEnrichedMachines();
  let targetMachines = [] as typeof allMachines;
  if (Array.isArray(body.machineIds) && body.machineIds.length > 0) {
    const idSet = new Set(body.machineIds.map(String));
    targetMachines = allMachines.filter((m) => idSet.has(m.id));
  } else if (typeof body.groupName === 'string' && body.groupName.trim()) {
    const grp = body.groupName.trim();
    targetMachines = allMachines.filter((m) => m.groupName === grp);
  }

  if (targetMachines.length === 0) {
    res.status(400).json({ error: 'Selecione ao menos uma estação ou grupo válido.' });
    return;
  }

  let scheduledFor: string | null = null;
  if (body.scheduledFor) {
    const ts = Date.parse(String(body.scheduledFor));
    if (!Number.isFinite(ts)) {
      res.status(400).json({ error: 'Data/hora de agendamento inválida.' });
      return;
    }
    scheduledFor = new Date(ts).toISOString();
  }

  const run = createPlaybookRun({
    playbook,
    resolvedScript: resolved.script,
    adminId: req.admin.id,
    adminEmail: req.admin.email,
    adminName: req.admin.name,
    targets: targetMachines.map((m) => ({ id: m.id, hostname: m.hostname })),
    scheduledFor,
  });

  if (run.status === 'running') {
    dispatchPlaybookRun(run.id);
  }

  insertAuditLog({
    id: crypto.randomUUID(),
    adminId: req.admin.id,
    adminEmail: req.admin.email,
    adminName: req.admin.name,
    action: run.status === 'scheduled' ? 'playbook_run_scheduled' : 'playbook_run_started',
    details: `${playbook.name} -> ${targetMachines.length} estação(ões)${scheduledFor ? ` agendado para ${scheduledFor}` : ''}`,
    ipAddress: getReqIp(req),
  });

  res.status(201).json({ run: getPlaybookRun(run.id) || run });
});

app.get('/api/playbooks/runs', requireAdmin, (_req, res) => {
  res.json({ runs: listPlaybookRuns(40) });
});

app.post('/api/playbooks/runs/:runId/cancel', requireAdmin, (req: AuthenticatedRequest, res) => {
  const runId = String(req.params.runId || '');
  const existing = getPlaybookRun(runId);
  if (!existing) {
    res.status(404).json({ error: 'Execução não encontrada.' });
    return;
  }
  clearPlaybookRunTimers(runId);
  const updated = cancelPlaybookRun(runId);
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'playbook_run_cancelled',
      details: `Execução cancelada: ${existing.playbookName} (${runId})`,
      ipAddress: getReqIp(req),
    });
  }
  res.json({ run: updated });
});

const playbookScheduleTimer = setInterval(() => {
  try {
    const dueIds = getDueScheduledPlaybookRunIds();
    for (const runId of dueIds) {
      dispatchPlaybookRun(runId);
    }
  } catch {
    // ignore
  }
}, 30_000);
playbookScheduleTimer.unref?.();

// Phase 3: Secure Agent Auto-Update Routes
app.get('/api/agent/update-manifest', requireAdmin, async (_req, res) => {
  try {
    const manifest = await getAgentUpdateManifest();
    const machines = getEnrichedMachines();
    const outdatedCount = machines.filter((m) => isAgentOutdated(m.agentVersion)).length;
    res.json({ ...manifest, outdatedCount });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Falha ao gerar manifesto de atualização.' });
  }
});

app.put('/api/agent/update-window', requireAdmin, (req, res) => {
  const body = (req.body || {}) as { enabled?: boolean; startHour?: number; endHour?: number };
  const saved = setUpdateWindowConfig({
    enabled: Boolean(body.enabled),
    startHour: Number(body.startHour ?? 2),
    endHour: Number(body.endHour ?? 5),
  });
  res.json({ window: saved });
});

app.get('/api/settings/failover', requireAdmin, (_req, res) => {
  res.json({ failover: getFailoverConfig() });
});

app.put('/api/settings/failover', requireAdmin, (req: AuthenticatedRequest, res) => {
  const body = (req.body || {}) as {
    backupServerUrls?: string[];
    failoverDelayMs?: number;
    primaryDwellMs?: number;
  };
  const { config, invalidUrls } = setFailoverConfig(body);
  if (invalidUrls.length > 0) {
    res.status(400).json({
      error: `URL(s) de servidor reserva inválida(s): ${invalidUrls.join(', ')}. Use ws:// ou wss://.`,
    });
    return;
  }
  broadcastFailoverConfig(config);
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'failover_config_updated',
      machineId: null,
      machineHostname: null,
      details: `${config.backupServerUrls.length} servidor(es) reserva; troca=${Math.round(config.failoverDelayMs / 1000)}s; retorno=${Math.round(config.primaryDwellMs / 1000)}s`,
      ipAddress: String(req.ip || req.socket.remoteAddress || ''),
    });
  }
  res.json({ failover: config });
});

app.get('/api/agent/update-bundle', async (req, res) => {
  const authHeader = String(req.headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const validUpdateToken = verifyAgentUpdateToken(token);
  const validAdmin = validUpdateToken ? null : verifyAdminToken(token);
  if (!validUpdateToken && !validAdmin) {
    res.status(401).json({ error: 'Token de atualização inválido ou expirado.' });
    return;
  }
  try {
    const info = await getSignedAgentBundle();
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('X-vDesk-Version', info.version);
    res.setHeader('X-vDesk-SHA256', info.sha256);
    res.setHeader('X-vDesk-Signature', info.signature);
    res.send(info.bundleBuffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Falha ao gerar pacote do agente.' });
  }
});

app.post('/api/agent/update-trigger', requireAdmin, async (req: AuthenticatedRequest, res) => {
  const body = (req.body || {}) as {
    machineIds?: string[];
    groupName?: string;
    forceOutsideWindow?: boolean;
  };
  const all = getEnrichedMachines();
  let targets: string[] = [];
  if (Array.isArray(body.machineIds) && body.machineIds.length > 0) {
    targets = body.machineIds.map(String);
  } else if (typeof body.groupName === 'string' && body.groupName.trim()) {
    targets = all
      .filter((m) => m.groupName === body.groupName!.trim() && isAgentOutdated(m.agentVersion))
      .map((m) => m.id);
  } else {
    targets = all.filter((m) => isAgentOutdated(m.agentVersion)).map((m) => m.id);
  }

  const results: Array<{ machineId: string; status: string }> = [];
  for (const id of targets) {
    const r = await dispatchAgentUpdate(id, {
      forceOutsideWindow: Boolean(body.forceOutsideWindow),
      admin: req.admin,
      ipAddress: req.ip || '',
    });
    results.push({ machineId: id, status: r.status });
  }
  res.json({ latestVersion: getLatestAgentVersion(), results });
});

app.post('/api/groups', requireAdmin, (req: AuthenticatedRequest, res) => {
  const { name, description } = req.body as { name?: string; description?: string };
  if (!name || !name.trim()) {
    res.status(400).json({ error: 'Nome do grupo é obrigatório.' });
    return;
  }
  try {
    const group = createGroup(`grp-${crypto.randomUUID().slice(0, 8)}`, name, description || '');
    if (req.admin) {
      insertAuditLog({
        id: crypto.randomUUID(),
        adminId: req.admin.id,
        adminEmail: req.admin.email,
        adminName: req.admin.name,
        action: 'group_created',
        details: `Grupo criado: ${group.name}`,
        ipAddress: getReqIp(req),
      });
    }
    res.json({ group });
  } catch {
    res.status(409).json({ error: 'Já existe um grupo com esse nome.' });
  }
});

app.get('/api/admins', requireAdmin, (_req, res) => {
  res.json({ admins: listAdmins() });
});

app.post('/api/admins', requireAdmin, (req: AuthenticatedRequest, res) => {
  const { email, name, password } = req.body as { email?: string; name?: string; password?: string };
  if (!email || !name || !password || password.length < 8) {
    res.status(400).json({ error: 'Nome, e-mail e senha (mínimo 8 caracteres) são obrigatórios.' });
    return;
  }
  if (getAdminByEmail(email)) {
    res.status(409).json({ error: 'Já existe um Administrador de TI com este e-mail.' });
    return;
  }
  const { hash, salt } = hashPassword(password);
  const created = createAdmin({
    id: `adm-${crypto.randomUUID()}`,
    email,
    name,
    passwordHash: hash,
    passwordSalt: salt,
  });
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: 'admin_created',
      details: `Administrador criado: ${created.email}`,
      ipAddress: getReqIp(req),
    });
  }
  res.json({ admin: created });
});

app.patch('/api/admins/:id/status', requireAdmin, (req: AuthenticatedRequest, res) => {
  const { id } = req.params;
  const { active } = req.body as { active?: boolean };
  if (req.admin?.id === id && active === false) {
    res.status(400).json({ error: 'Não é possível desativar a própria conta autenticada.' });
    return;
  }
  const updated = setAdminActive(id, Boolean(active));
  if (!updated) {
    res.status(404).json({ error: 'Administrador não encontrado.' });
    return;
  }
  if (req.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: req.admin.id,
      adminEmail: req.admin.email,
      adminName: req.admin.name,
      action: updated.active ? 'admin_activated' : 'admin_deactivated',
      details: `Conta ${updated.email} -> ${updated.active ? 'ativa' : 'desativada'}`,
      ipAddress: getReqIp(req),
    });
  }
  res.json({ admin: updated });
});

app.get('/api/network/devices', requireAdmin, async (_req, res) => {
  try {
    const result = await getMergedNetworkDevices(getEnrichedMachines());
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Falha ao consultar rede.' });
  }
});

app.post('/api/network/scan', requireAdmin, async (req: AuthenticatedRequest, res) => {
  try {
    const { cidr } = (req.body || {}) as { cidr?: string };
    const scanInfo = await runNetworkDiscoveryScan(cidr);
    const merged = await getMergedNetworkDevices(getEnrichedMachines());
    res.json({
      ...merged,
      scannedCidr: scanInfo.scannedCidr,
      discoveredCount: scanInfo.discoveredCount,
    });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Falha na varredura de rede.' });
  }
});

// Zero-config self-contained Windows station installer download (baked-in agent bundle + server URL)
app.get('/api/download/station-installer', requireAdmin, async (req, res) => {
  try {
    const { wsUrl } = resolvePublicUrls(req);

    const rawGroup = String(req.query.group || 'Matriz — Administrativo');
    const safeGroup = rawGroup.replace(/[^a-zA-Z0-9À-ÿ _.-]/g, '').slice(0, 64) || 'Matriz — Administrativo';

    const agentBundleJs = await getCompiledAgentBundle();
    const enrollmentKey = process.env.AGENT_ENROLLMENT_KEY?.trim() || '';
    const batContent = buildSelfContainedBatInstaller({
      wsUrl,
      groupName: safeGroup,
      agentBundleJs,
      enrollmentKey: enrollmentKey || undefined,
    });

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Estacao.bat"');
    res.send(batContent);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao gerar instalador.' });
  }
});

// Direct Windows Server Configurator download
app.get('/api/download/server-installer', requireAdmin, (_req, res) => {
  const batContent = buildServerConfiguratorBat(PORT);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Configurar-Servidor.bat"');
  res.send(batContent);
});

// Total Windows Uninstaller (cleanly removes agent, TI app, tasks, registry, shortcuts, and folders)
app.get('/api/download/uninstaller', requireAdmin, (_req, res) => {
  const batContent = buildTotalUninstallerBat();
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Desinstalador-Total.bat"');
  res.send(batContent);
});

// Native Windows .EXE Generator (compiles vDesk-Estacao.exe + vDesk-Servidor.exe via built-in .NET csc.exe)
app.get('/api/download/exe-builder', requireAdmin, async (req, res) => {
  try {
    const { panelUrl, wsUrl } = resolvePublicUrls(req);

    const rawGroup = String(req.query.group || 'Matriz — Administrativo');
    const safeGroup = rawGroup.replace(/[^a-zA-Z0-9À-ÿ _.-]/g, '').slice(0, 64) || 'Matriz — Administrativo';

    const agentBundleJs = await getCompiledAgentBundle();
    const enrollmentKey = process.env.AGENT_ENROLLMENT_KEY?.trim() || '';
    const batContent = buildWindowsExeGeneratorBat({
      wsUrl,
      panelUrl,
      groupName: safeGroup,
      agentBundleJs,
      enrollmentKey: enrollmentKey || undefined,
    });

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Gerar-Executaveis.bat"');
    res.send(batContent);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao gerar compilador .exe.' });
  }
});

app.get('/api/download/capabilities', requireAdmin, (_req, res) => {
  res.json({ isWindowsServer: process.platform === 'win32' });
});

// All-in-one self-extracting full suite installer (zero manual ZIP extraction)
app.get('/api/download/full-installer', requireAdmin, (req, res) => {
  try {
    const { panelUrl, wsUrl } = resolvePublicUrls(req);

    const rawGroup = String(req.query.group || 'Matriz — Administrativo');
    const safeGroup = rawGroup.replace(/[^a-zA-Z0-9À-ÿ _.-]/g, '').slice(0, 64) || 'Matriz — Administrativo';

    const installerBat = buildAllInOneWindowsInstallerBat({
      panelUrl,
      wsUrl,
      groupName: safeGroup,
      defaultPort: PORT,
    });

    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Instalador-Completo.bat"');
    res.send(installerBat);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao empacotar instalador completo.' });
  }
});

// Direct .EXE download when hosted on Windows Server
app.get('/api/download/station-exe', requireAdmin, async (req, res) => {
  try {
    const { wsUrl } = resolvePublicUrls(req);

    const rawGroup = String(req.query.group || 'Matriz — Administrativo');
    const safeGroup = rawGroup.replace(/[^a-zA-Z0-9À-ÿ _.-]/g, '').slice(0, 64) || 'Matriz — Administrativo';

    const agentBundleJs = await getCompiledAgentBundle();
    const enrollmentKey = process.env.AGENT_ENROLLMENT_KEY?.trim() || '';
    const exeBuffer = await compileWindowsExeOnServer({
      kind: 'station',
      wsUrl,
      groupName: safeGroup,
      agentBundleJs,
      enrollmentKey: enrollmentKey || undefined,
    });

    res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
    res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Estacao.exe"');
    res.send(exeBuffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao compilar .exe da estação.' });
  }
});

app.get('/api/download/server-exe', requireAdmin, async (_req, res) => {
  try {
    const exeBuffer = await compileWindowsExeOnServer({
      kind: 'server',
      defaultPort: PORT,
    });

    res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
    res.setHeader('Content-Disposition', 'attachment; filename="vDesk-Servidor.exe"');
    res.send(exeBuffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao compilar .exe do servidor.' });
  }
});

app.get('/api/download/panel-exe', requireAdmin, async (req, res) => {
  try {
    const { panelUrl } = resolvePublicUrls(req);

    const exeBuffer = await compileWindowsExeOnServer({
      kind: 'panel',
      panelUrl,
    });

    res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
    res.setHeader('Content-Disposition', 'attachment; filename="vDesk-App.exe"');
    res.send(exeBuffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao compilar .exe do aplicativo.' });
  }
});

app.get('/api/download/panel-installer-exe', requireAdmin, async (req, res) => {
  try {
    const { panelUrl } = resolvePublicUrls(req);

    const exeBuffer = await compileWindowsExeOnServer({
      kind: 'panel-installer',
      panelUrl,
    });

    res.setHeader('Content-Type', 'application/vnd.microsoft.portable-executable');
    res.setHeader('Content-Disposition', 'attachment; filename="Instalar-vDesk-App.exe"');
    res.send(exeBuffer);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Erro ao compilar instalador do aplicativo.' });
  }
});

async function startServer() {
  const httpServer = http.createServer(app);
  httpServer.on('connection', (sock) => {
    sock.setNoDelay(true);
  });
  attachWebSocketHub(httpServer);
  startLanBeacon(PORT);

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    const publicHttps = getConfiguredHttpsAppUrl();
    console.log(`[vDesk] Servidor ativo em http://0.0.0.0:${PORT}`);
    if (publicHttps) {
      console.log(`[vDesk] URL pública configurada: ${publicHttps.origin} (WSS: wss://${publicHttps.host}/ws/agent)`);
      if (isSetupRequired() && !isSetupPasscodeRequired()) {
        console.warn('[vDesk] AVISO: Nenhum administrador cadastrado e ADMIN_PASSCODE não definido. Defina ADMIN_PASSCODE para proteger o primeiro acesso.');
      }
      if (!isEnrollmentKeyRequired()) {
        console.warn('[vDesk] AVISO: AGENT_ENROLLMENT_KEY não definida. Recomenda-se definir para restringir o cadastro de estações.');
      }
    }
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[vDesk] Recebido ${signal}. Encerrando com segurança...`);

    const forceTimer = setTimeout(() => {
      closeDatabaseGracefully();
      process.exit(0);
    }, 8000);
    forceTimer.unref();

    stopLanBeacon();
    closeWebSocketHub();

    httpServer.close(() => {
      closeDatabaseGracefully();
      clearTimeout(forceTimer);
      console.log('[vDesk] Encerramento concluído.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer();
