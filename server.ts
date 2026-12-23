import crypto from 'crypto';
import dotenv from 'dotenv';
import express from 'express';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { buildSelfContainedBatInstaller, getCompiledAgentBundle } from './server/agent-bundle.ts';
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
  hashPassword,
  isEnrollmentKeyRequired,
  isSetupPasscodeRequired,
  isSetupRequired,
  issueAdminToken,
  requireAdmin,
  verifyAdminToken,
} from './server/auth.ts';
import {
  checkDatabaseHealth,
  closeDatabaseGracefully,
  createAdmin,
  createGroup,
  deleteMachine,
  getAdminByEmail,
  listAdmins,
  listGroups,
  setAdminActive,
  updateMachineMetadata,
} from './server/db.ts';
import { startLanBeacon, stopLanBeacon } from './server/lan-beacon.ts';
import { getMergedNetworkDevices, runNetworkDiscoveryScan } from './server/network-scanner.ts';
import {
  attachWebSocketHub,
  broadcastMachinesSnapshot,
  closeWebSocketHub,
  getEnrichedMachineByAccessCode,
  getEnrichedMachines,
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

app.post('/api/auth/setup', (req, res) => {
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
    const token = issueAdminToken(admin);
    res.json({ token, admin });
  } catch (err) {
    if (err instanceof SetupAuthorizationError) {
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
  const admin = authenticateAdminCredentials(email, password);
  if (!admin) {
    res.status(401).json({ error: 'Credenciais inválidas ou conta sem permissão de Administrador de TI.' });
    return;
  }
  const token = issueAdminToken(admin);
  res.json({ token, admin });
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
  broadcastMachinesSnapshot();
  res.json({ ok: true });
});

app.post('/api/groups', requireAdmin, (req, res) => {
  const { name, description } = req.body as { name?: string; description?: string };
  if (!name || !name.trim()) {
    res.status(400).json({ error: 'Nome do grupo é obrigatório.' });
    return;
  }
  try {
    const group = createGroup(`grp-${crypto.randomUUID().slice(0, 8)}`, name, description || '');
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
