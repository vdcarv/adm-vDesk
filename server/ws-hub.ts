import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import type { Server as HttpServer } from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  AdminUser,
  AgentUpdateStatus,
  BatchActionType,
  CaptureEngine,
  FailoverConfig,
  FramePayload,
  MachineRecord,
  MachineStatus,
  MonitorInfo,
  QualityPreset,
  RemoteInputEvent,
  ServerRole,
  SessionStreamStats,
} from '../shared/protocol.ts';
import { getFailoverConfig } from './failover.ts';
import {
  getAgentUpdateManifest,
  getLatestAgentVersion,
  isAgentOutdated,
  isInsideUpdateWindow,
  issueAgentUpdateToken,
} from './agent-update.ts';
import { verifyAdminToken, verifyAgentEnrollmentKey } from './auth.ts';
import {
  getDirectedBroadcast,
  getSlash24Prefix,
  isPrivateIpv4,
  normalizeMac,
  sendWolUdpPacket,
} from './alerts.ts';
import {
  getPlaybookRunInternal,
  markPlaybookResult,
} from './playbooks.ts';
import {
  formatAccessCode,
  getMachineByAccessCode,
  getMachineById,
  insertAuditLog,
  listMachines,
  setMachineStatus,
  setMachineUpdateStatus,
  updateMachineTelemetry,
  upsertMachineFromAgent,
} from './db.ts';

const SERVER_PROTOCOL_VERSION = 2;
const MIN_AGENT_PROTOCOL_VERSION = 1;

interface PendingAgentConsent {
  sessionId: string;
  adminConnId: string;
  monitorIndex: number;
  quality: QualityPreset;
  hideRemoteCursor: boolean;
}

interface ConnectedAgent {
  machineId: string;
  machineIdBuf: Buffer;
  socket: WebSocket;
  ipAddress: string;
  isAlive: boolean;
  activeAdmins: Set<string>;
  pendingConsents: Map<string, PendingAgentConsent>;
  lastKeyframeReqAt: number;
  lastCongestionSignalAt: number;
  lastThumbnail: string | null;
  lastThumbnailAt: string | null;
  captureEngine?: CaptureEngine;
  captureMs?: number | null;
  captureFallbackReason?: string | null;
  pendingUpdateForce?: boolean | null;
  serverRole?: ServerRole;
  connectedServerUrl?: string | null;
}

interface ConnectedAdmin {
  connectionId: string;
  admin: AdminUser;
  socket: WebSocket;
  ipAddress: string;
  isAlive: boolean;
  binaryFrames: boolean;
  attachedSessions: Map<string, { startedAt: number; monitorIndex: number; quality: QualityPreset; hideRemoteCursor: boolean }>;
  pendingConsents: Map<string, { sessionId: string; startedAt: number; monitorIndex: number; quality: QualityPreset; hideRemoteCursor: boolean }>;
  needsKeyframe: Set<string>;
}

const agents = new Map<string, ConnectedAgent>();
const admins = new Map<string, ConnectedAdmin>();
const thumbnailCache = new Map<string, { dataUrl: string; updatedAt: string }>();
const pendingAgentReconnects = new Map<
  string,
  {
    activeAdmins: Set<string>;
    pendingConsents: Map<string, PendingAgentConsent>;
    lastThumbnail: string | null;
    lastThumbnailAt: string | null;
    timer: ReturnType<typeof setTimeout>;
  }
>();

let activeWss: WebSocketServer | null = null;
let heartbeatInterval: ReturnType<typeof setInterval> | null = null;

function getClientIp(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress?.replace('::ffff:', '') || '127.0.0.1';
}

function safeSend(socket: WebSocket, payload: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // ignore send race on closing socket
    }
  }
}

function computeAllowDirty(agentConn: ConnectedAgent): boolean {
  if (agentConn.activeAdmins.size === 0) return true;
  for (const adminConnId of agentConn.activeAdmins) {
    const adm = admins.get(adminConnId);
    if (adm && !adm.binaryFrames) {
      return false;
    }
  }
  return true;
}

function computeHideRemoteCursor(agentConn: ConnectedAgent): boolean {
  if (agentConn.activeAdmins.size === 0) return false;
  for (const adminConnId of agentConn.activeAdmins) {
    const adm = admins.get(adminConnId);
    const sess = adm?.attachedSessions.get(agentConn.machineId);
    if (!sess || !sess.hideRemoteCursor) {
      return false;
    }
  }
  return true;
}

function requestAgentKeyframe(agentConn: ConnectedAgent): void {
  const now = Date.now();
  if (now - agentConn.lastKeyframeReqAt < 500) return;
  agentConn.lastKeyframeReqAt = now;
  safeSend(agentConn.socket, { type: 'server:request_keyframe' });
}

function signalAgentCongestion(agentConn: ConnectedAgent, durationMs = 1200): void {
  const now = Date.now();
  if (now - agentConn.lastCongestionSignalAt < 400) return;
  agentConn.lastCongestionSignalAt = now;
  safeSend(agentConn.socket, { type: 'server:congestion', durationMs });
}

export function getEnrichedMachines(): MachineRecord[] {
  const rows = listMachines();
  return rows.map((m) => {
    const conn = agents.get(m.id);
    const thumb = thumbnailCache.get(m.id);
    let activeAdminName: string | null = null;
    if (conn && conn.activeAdmins.size > 0) {
      const firstAdminConnId = Array.from(conn.activeAdmins)[0];
      activeAdminName = admins.get(firstAdminConnId)?.admin.name || null;
    }
    const status: MachineStatus = conn
      ? conn.activeAdmins.size > 0
        ? 'in_session'
        : 'online'
      : 'offline';
    return {
      ...m,
      status,
      activeAdminName,
      thumbnailDataUrl: thumb?.dataUrl || null,
      thumbnailUpdatedAt: thumb?.updatedAt || null,
      captureEngine: conn?.captureEngine,
      captureMs: conn?.captureMs ?? null,
      captureFallbackReason: conn?.captureFallbackReason ?? null,
    };
  });
}

export function getEnrichedMachineByAccessCode(rawCodeOrId: string): MachineRecord | null {
  const m = getMachineByAccessCode(rawCodeOrId);
  if (!m) return null;
  const conn = agents.get(m.id);
  const thumb = thumbnailCache.get(m.id);
  let activeAdminName: string | null = null;
  if (conn && conn.activeAdmins.size > 0) {
    const firstAdminConnId = Array.from(conn.activeAdmins)[0];
    activeAdminName = admins.get(firstAdminConnId)?.admin.name || null;
  }
  const status: MachineStatus = conn
    ? conn.activeAdmins.size > 0
      ? 'in_session'
      : 'online'
    : 'offline';
  return {
    ...m,
    status,
    activeAdminName,
    thumbnailDataUrl: thumb?.dataUrl || null,
    thumbnailUpdatedAt: thumb?.updatedAt || null,
    captureEngine: conn?.captureEngine,
    captureMs: conn?.captureMs ?? null,
    captureFallbackReason: conn?.captureFallbackReason ?? null,
    serverRole: conn?.serverRole,
    connectedServerUrl: conn?.connectedServerUrl ?? null,
  };
}

export function broadcastMachinesSnapshot(): void {
  const snapshot = getEnrichedMachines();
  for (const conn of admins.values()) {
    safeSend(conn.socket, { type: 'machines:snapshot', machines: snapshot });
  }
}

export function broadcastFailoverConfig(cfg: FailoverConfig): void {
  for (const conn of agents.values()) {
    safeSend(conn.socket, {
      type: 'server:failover_config',
      backupServerUrls: cfg.backupServerUrls,
      failoverDelayMs: cfg.failoverDelayMs,
      primaryDwellMs: cfg.primaryDwellMs,
    });
  }
}

export async function sendWolViaPeerOrServer(
  target: MachineRecord
): Promise<{ ok: boolean; via?: 'peer' | 'server'; peerHostname?: string; message: string }> {
  const mac = normalizeMac(target.macAddress);
  if (!mac) {
    return {
      ok: false,
      message: 'MAC address ainda não reportado por esta estação. Conecte o agente v2.4.0+ ao menos uma vez.',
    };
  }
  const targetPrefix = getSlash24Prefix(target.ipAddress);
  const broadcastIp = getDirectedBroadcast(target.ipAddress);
  if (targetPrefix) {
    for (const [id, conn] of agents.entries()) {
      if (id === target.id || conn.socket.readyState !== WebSocket.OPEN) continue;
      const peer = getMachineById(id);
      if (peer && getSlash24Prefix(peer.ipAddress) === targetPrefix) {
        safeSend(conn.socket, {
          type: 'server:send_wol',
          macAddress: mac,
          broadcastIp,
        });
        return {
          ok: true,
          via: 'peer',
          peerHostname: peer.hostname,
          message: `Pacote Wake-on-LAN enviado para ${mac} via estação ${peer.hostname} na sub-rede ${targetPrefix}.0/24.`,
        };
      }
    }
  }
  if (isPrivateIpv4(target.ipAddress)) {
    try {
      await sendWolUdpPacket(mac, broadcastIp, 9);
      return {
        ok: true,
        via: 'server',
        message: `Pacote Wake-on-LAN enviado diretamente pelo servidor para ${mac} (${broadcastIp}:9).`,
      };
    } catch {
      // fall through to clear explanation
    }
  }
  return {
    ok: false,
    message:
      'Não há nenhuma outra estação online na mesma rede local para retransmitir o Wake-on-LAN a partir do servidor em nuvem.',
  };
}

const activePlaybookTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function clearPlaybookRunTimers(runId: string): void {
  const prefix = `${runId}:`;
  for (const [k, t] of activePlaybookTimers.entries()) {
    if (k.startsWith(prefix)) {
      clearTimeout(t);
      activePlaybookTimers.delete(k);
    }
  }
}

export function dispatchPlaybookRun(runId: string): void {
  const info = getPlaybookRunInternal(runId);
  if (!info || info.run.cancelled) return;
  for (const resItem of info.run.results) {
    if (resItem.status !== 'pending') continue;
    const agentConn = agents.get(resItem.machineId);
    if (!agentConn || agentConn.socket.readyState !== WebSocket.OPEN) {
      markPlaybookResult(runId, resItem.machineId, 'offline', 'Estação offline no momento da execução.');
      continue;
    }
    markPlaybookResult(runId, resItem.machineId, 'running', 'Executando na estação...');
    safeSend(agentConn.socket, {
      type: 'server:playbook_run',
      runId,
      script: info.resolvedScript,
      timeoutSec: info.timeoutSec,
    });
    const timerKey = `${runId}:${resItem.machineId}`;
    const timer = setTimeout(() => {
      activePlaybookTimers.delete(timerKey);
      markPlaybookResult(runId, resItem.machineId, 'timeout', `Timeout após ${info.timeoutSec}s sem resposta da estação.`);
    }, (info.timeoutSec + 10) * 1000);
    timer.unref?.();
    activePlaybookTimers.set(timerKey, timer);
  }
}

export async function dispatchAgentUpdate(
  machineId: string,
  options: { forceOutsideWindow?: boolean; admin?: AdminUser; ipAddress?: string } = {}
): Promise<{ status: 'dispatched' | 'deferred' | 'pending' | 'up_to_date' | 'offline'; version: string }> {
  const machine = getMachineById(machineId);
  const latestVersion = getLatestAgentVersion();
  if (!machine) {
    return { status: 'offline', version: latestVersion };
  }
  if (!isAgentOutdated(machine.agentVersion)) {
    setMachineUpdateStatus(machineId, 'ok', machine.agentVersion, 'Já está na versão mais recente.');
    broadcastMachinesSnapshot();
    return { status: 'up_to_date', version: latestVersion };
  }
  const agentConn = agents.get(machineId);
  if (!agentConn || agentConn.socket.readyState !== WebSocket.OPEN) {
    setMachineUpdateStatus(machineId, 'pending', latestVersion, 'Aguardando estação ficar online para atualizar.');
    broadcastMachinesSnapshot();
    return { status: 'offline', version: latestVersion };
  }
  if (!options.forceOutsideWindow && !isInsideUpdateWindow()) {
    setMachineUpdateStatus(machineId, 'pending', latestVersion, 'Aguardando janela de manutenção configurada.');
    broadcastMachinesSnapshot();
    return { status: 'pending', version: latestVersion };
  }
  if (agentConn.activeAdmins.size > 0 || agentConn.pendingConsents.size > 0) {
    agentConn.pendingUpdateForce = Boolean(options.forceOutsideWindow);
    setMachineUpdateStatus(machineId, 'pending', latestVersion, 'Aguardando encerramento da sessão remota ativa.');
    broadcastMachinesSnapshot();
    return { status: 'deferred', version: latestVersion };
  }
  agentConn.pendingUpdateForce = null;
  const manifest = await getAgentUpdateManifest();
  const token = issueAgentUpdateToken(machineId, manifest.version);
  safeSend(agentConn.socket, {
    type: 'server:update_agent',
    version: manifest.version,
    sha256: manifest.sha256,
    signature: manifest.signature,
    publicKeyPem: manifest.publicKeyPem,
    downloadPath: manifest.downloadPath,
    token,
    rollbackTimeoutMs: 120000,
  });
  if (options.admin) {
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: options.admin.id,
      adminEmail: options.admin.email,
      adminName: options.admin.name,
      action: 'agent_update_triggered',
      machineId: machine.id,
      machineHostname: machine.hostname,
      details: `Disparada atualização ${machine.agentVersion} -> ${manifest.version}`,
      ipAddress: options.ipAddress || '',
    });
  }
  broadcastMachinesSnapshot();
  return { status: 'dispatched', version: manifest.version };
}

export function attachWebSocketHub(httpServer: HttpServer): void {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 32 * 1024 * 1024, // 32 MiB max for file transfers & HD frames
  });

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws/agent' && url.pathname !== '/ws/admin') {
      return;
    }

    if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') {
      socket.setNoDelay(true);
    }
    if ('setKeepAlive' in socket && typeof socket.setKeepAlive === 'function') {
      socket.setKeepAlive(true, 15000);
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (url.pathname === '/ws/agent') {
        handleAgentConnection(ws, req);
      } else {
        handleAdminConnection(ws, req);
      }
    });
  });

  activeWss = wss;

  // Periodic heartbeat check + protocol ping/pong watchdog for half-open sockets
  if (heartbeatInterval) clearInterval(heartbeatInterval);
  heartbeatInterval = setInterval(() => {
    for (const [id, agent] of agents.entries()) {
      if (agent.socket.readyState !== WebSocket.OPEN) {
        agents.delete(id);
        if (!pendingAgentReconnects.has(id)) {
          setMachineStatus(id, 'offline');
          broadcastMachinesSnapshot();
        }
        continue;
      }
      if (!agent.isAlive) {
        try {
          agent.socket.terminate();
        } catch {
          agents.delete(id);
          if (!pendingAgentReconnects.has(id)) {
            setMachineStatus(id, 'offline');
            broadcastMachinesSnapshot();
          }
        }
        continue;
      }
      agent.isAlive = false;
      try {
        agent.socket.ping();
      } catch {
        // ignore
      }
    }
    for (const [connId, admin] of admins.entries()) {
      if (admin.socket.readyState !== WebSocket.OPEN) {
        admins.delete(connId);
        continue;
      }
      if (!admin.isAlive) {
        try {
          admin.socket.terminate();
        } catch {
          admins.delete(connId);
        }
        continue;
      }
      admin.isAlive = false;
      try {
        admin.socket.ping();
      } catch {
        // ignore
      }
    }
  }, 15000);
}

export function closeWebSocketHub(): void {
  if (heartbeatInterval) {
    clearInterval(heartbeatInterval);
    heartbeatInterval = null;
  }
  for (const held of pendingAgentReconnects.values()) {
    clearTimeout(held.timer);
  }
  pendingAgentReconnects.clear();
  for (const agent of agents.values()) {
    try {
      agent.socket.close(1001, 'Server shutting down');
    } catch {
      // ignore
    }
  }
  agents.clear();
  for (const admin of admins.values()) {
    try {
      admin.socket.close(1001, 'Server shutting down');
    } catch {
      // ignore
    }
  }
  admins.clear();
  if (activeWss) {
    try {
      activeWss.close();
    } catch {
      // ignore
    }
    activeWss = null;
  }
}

function forwardAgentReplyToAdmin(
  agentConn: ConnectedAgent,
  msg: Record<string, unknown>,
  outType: string
): void {
  const targetAdminConnId = typeof msg.targetAdminId === 'string' ? msg.targetAdminId : '';
  const payload = { ...msg, type: outType, machineId: agentConn.machineId };
  if (targetAdminConnId) {
    const adminConn = admins.get(targetAdminConnId);
    if (adminConn && agentConn.activeAdmins.has(targetAdminConnId)) {
      safeSend(adminConn.socket, payload);
      return;
    }
  }
  for (const adminConnId of agentConn.activeAdmins) {
    const adminConn = admins.get(adminConnId);
    if (adminConn) {
      safeSend(adminConn.socket, payload);
    }
  }
}

function handleAgentConnection(ws: WebSocket, req: IncomingMessage): void {
  const ipAddress = getClientIp(req);
  let authenticatedMachineId: string | null = null;

  const authTimeout = setTimeout(() => {
    if (!authenticatedMachineId) {
      ws.close(4001, 'Agent authentication timeout');
    }
  }, 8000);

  ws.on('pong', () => {
    if (authenticatedMachineId) {
      const conn = agents.get(authenticatedMachineId);
      if (conn) conn.isAlive = true;
    }
  });

  ws.on('message', (raw, isBinary) => {
    if (authenticatedMachineId) {
      const conn = agents.get(authenticatedMachineId);
      if (conn) conn.isAlive = true;
    }
    if (isBinary && authenticatedMachineId) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
      if (
        buf.length > 23 &&
        buf[0] === 0x41 &&
        buf[1] === 0x4c &&
        buf[2] === 0x46 &&
        (buf[3] === 0x31 || buf[3] === 0x32)
      ) {
        const isDelta = buf[3] === 0x32;
        const headerLen = isDelta ? 39 : 23;
        if (buf.length <= headerLen) return;

        const agentConn = agents.get(authenticatedMachineId);
        if (!agentConn || agentConn.activeAdmins.size === 0) return;

        const inIdLen = buf.readUInt16LE(5);
        const jpegOffset = headerLen + inIdLen;
        if (jpegOffset >= buf.length) return;

        const idBuf = agentConn.machineIdBuf;
        const jpegLen = buf.length - jpegOffset;
        const outBuf = Buffer.allocUnsafe(headerLen + idBuf.length + jpegLen);
        outBuf[0] = 0x41;
        outBuf[1] = 0x4c;
        outBuf[2] = 0x46;
        outBuf[3] = buf[3];
        outBuf[4] = buf[4];
        outBuf.writeUInt16LE(idBuf.length, 5);
        buf.copy(outBuf, 7, 7, headerLen);
        idBuf.copy(outBuf, headerLen);
        buf.copy(outBuf, headerLen + idBuf.length, jpegOffset);

        let lazyJsonPayload: string | null = null;
        for (const adminConnId of agentConn.activeAdmins) {
          const adminConn = admins.get(adminConnId);
          if (!adminConn || adminConn.socket.readyState !== WebSocket.OPEN) continue;

          const adminBuffered = adminConn.socket.bufferedAmount;
          if (adminBuffered > 320 * 1024) {
            signalAgentCongestion(agentConn, adminBuffered > 640 * 1024 ? 1200 : 700);
          }

          if ((isDelta && adminBuffered > 640 * 1024) || (!isDelta && adminBuffered > 896 * 1024)) {
            adminConn.needsKeyframe.add(authenticatedMachineId);
            if (adminBuffered < 192 * 1024) {
              requestAgentKeyframe(agentConn);
            }
            continue;
          }

          if (adminConn.binaryFrames) {
            if (isDelta) {
              if (adminConn.needsKeyframe.has(authenticatedMachineId)) {
                if (adminBuffered < 160 * 1024) {
                  requestAgentKeyframe(agentConn);
                }
                continue;
              }
              try {
                adminConn.socket.send(outBuf, { binary: true });
              } catch {
                // ignore closing socket
              }
            } else {
              adminConn.needsKeyframe.delete(authenticatedMachineId);
              try {
                adminConn.socket.send(outBuf, { binary: true });
              } catch {
                // ignore closing socket
              }
            }
          } else {
            if (isDelta) {
              // Web UI expects full JPEG frames; switch agent to full frames & skip deltas
              safeSend(agentConn.socket, { type: 'server:session_config', allowDirty: false });
              requestAgentKeyframe(agentConn);
              continue;
            }
            if (!lazyJsonPayload) {
              const frame: FramePayload = {
                machineId: authenticatedMachineId,
                monitorIndex: buf[4],
                width: buf.readUInt32LE(7),
                height: buf.readUInt32LE(11),
                dataUrl: `data:image/jpeg;base64,${buf.subarray(jpegOffset).toString('base64')}`,
                timestamp: buf.readDoubleLE(15),
              };
              lazyJsonPayload = JSON.stringify({ type: 'session:frame', frame });
            }
            try {
              adminConn.socket.send(lazyJsonPayload);
            } catch {
              // ignore closing socket
            }
          }
        }
      }
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!authenticatedMachineId) {
      if (msg.type !== 'agent:auth') {
        ws.close(4003, 'Authentication required');
        return;
      }

      const enrollmentKey = String(msg.enrollmentKey || '');
      const envKeyRequired = Boolean(process.env.AGENT_ENROLLMENT_KEY?.trim());
      const check = envKeyRequired
        ? verifyAgentEnrollmentKey(enrollmentKey)
        : { valid: true, groupName: 'Matriz — Administrativo' };

      if (!check.valid) {
        const attemptedHost = String(msg.hostname || 'desconhecida').slice(0, 80);
        console.warn(`[vDesk agent] Rejected unauthorized station hostname=${attemptedHost} remote=${ipAddress}`);
        safeSend(ws, {
          type: 'server:auth_error',
          error: 'Estação não autorizada pelo servidor. Verifique a chave de enrollment (AGENT_ENROLLMENT_KEY).',
        });
        ws.close(4003, 'Unauthorized station');
        return;
      }

      if (msg.protocolVersion !== undefined) {
        const protoVer = Number(msg.protocolVersion);
        if (!Number.isInteger(protoVer) || protoVer < MIN_AGENT_PROTOCOL_VERSION || protoVer > SERVER_PROTOCOL_VERSION) {
          const attemptedHost = String(msg.hostname || 'desconhecida').slice(0, 80);
          console.warn(
            `[vDesk agent] Incompatible protocolVersion=${String(msg.protocolVersion)} from hostname=${attemptedHost} remote=${ipAddress}`
          );
          safeSend(ws, {
            type: 'server:auth_error',
            error: `Versão de protocolo do agente incompatível (${String(msg.protocolVersion)}). Atualize o servidor ou o agente (suportado: ${MIN_AGENT_PROTOCOL_VERSION}–${SERVER_PROTOCOL_VERSION}).`,
          });
          ws.close(4004, 'Incompatible protocol version');
          return;
        }
      }

      clearTimeout(authTimeout);
      const machineId = String(msg.machineId || '').trim() || `wks-${crypto.randomUUID().slice(0, 8)}`;
      const hostname = String(msg.hostname || 'ESTACAO-VDESK').slice(0, 80);
      const monitors = Array.isArray(msg.monitors)
        ? (msg.monitors as MonitorInfo[])
        : [{ index: 0, name: 'Monitor 1', width: 1920, height: 1080, primary: true }];

      authenticatedMachineId = machineId;

      const previous = agents.get(machineId);
      if (previous && previous.socket !== ws) {
        try {
          previous.socket.close(4000, 'Replaced by newer agent connection');
        } catch {
          // ignore
        }
      }

      const pendingGrace = pendingAgentReconnects.get(machineId);
      if (pendingGrace) {
        clearTimeout(pendingGrace.timer);
        pendingAgentReconnects.delete(machineId);
      }

      const existingAdmins = new Set<string>([
        ...(previous?.activeAdmins ? Array.from(previous.activeAdmins) : []),
        ...(pendingGrace?.activeAdmins ? Array.from(pendingGrace.activeAdmins) : []),
      ]);
      const newAgentConn: ConnectedAgent = {
        machineId,
        machineIdBuf: Buffer.from(machineId, 'utf8'),
        socket: ws,
        ipAddress,
        isAlive: true,
        activeAdmins: existingAdmins,
        pendingConsents: pendingGrace?.pendingConsents || new Map(),
        lastKeyframeReqAt: 0,
        lastCongestionSignalAt: 0,
        lastThumbnail: previous?.lastThumbnail || pendingGrace?.lastThumbnail || null,
        lastThumbnailAt: previous?.lastThumbnailAt || pendingGrace?.lastThumbnailAt || null,
        serverRole: msg.serverRole === 'backup' ? 'backup' : 'primary',
        connectedServerUrl: typeof msg.connectedServerUrl === 'string' ? msg.connectedServerUrl : null,
      };
      agents.set(machineId, newAgentConn);

      const machine = upsertMachineFromAgent({
        id: machineId,
        preferredAccessCode: typeof msg.accessCode === 'string' ? msg.accessCode : undefined,
        hostname,
        groupName: typeof msg.groupName === 'string' && msg.groupName ? msg.groupName : check.groupName,
        os: String(msg.os || 'Windows 11 Pro'),
        arch: String(msg.arch || 'x64'),
        ipAddress: String(msg.localIp || ipAddress),
        windowsUser: String(msg.windowsUser || 'usuario.estacao'),
        agentVersion: String(msg.agentVersion || '1.1.0'),
        monitors,
        status: existingAdmins.size > 0 ? 'in_session' : 'online',
        locked: Boolean(msg.locked),
      });
      updateMachineTelemetry(machine.id, {
        macAddress: typeof msg.macAddress === 'string' ? msg.macAddress : null,
        freeDiskGb: typeof msg.freeDiskGb === 'number' ? msg.freeDiskGb : null,
        totalDiskGb: typeof msg.totalDiskGb === 'number' ? msg.totalDiskGb : null,
        diskUsedPct: typeof msg.diskUsedPct === 'number' ? msg.diskUsedPct : null,
        uptimeSec: typeof msg.uptimeSec === 'number' ? msg.uptimeSec : null,
      });

      console.log(
        `[vDesk agent] ${hostname} (${machine.id}) v${String(msg.agentVersion || '?')} connected role=${newAgentConn.serverRole} ip=${String(msg.localIp || ipAddress)} remote=${ipAddress} monitors=${monitors.length}`
      );
      if (newAgentConn.serverRole === 'backup') {
        insertAuditLog({
          id: crypto.randomUUID(),
          adminId: 'system',
          adminEmail: 'system@vdesk.local',
          adminName: 'Failover',
          action: 'agent_connected_backup',
          machineId: machine.id,
          machineHostname: hostname,
          details: `Conectada ao servidor reserva ${newAgentConn.connectedServerUrl || ''}`,
          ipAddress,
        });
      }

      safeSend(ws, {
        type: 'server:auth_ok',
        machineId: machine.id,
        accessCode: machine.accessCode,
        unattendedMode: true,
        requireUserConsent: machine.requireConsent,
        serverProtocolVersion: SERVER_PROTOCOL_VERSION,
        minAgentProtocolVersion: MIN_AGENT_PROTOCOL_VERSION,
        latestAgentVersion: getLatestAgentVersion(),
        failoverConfig: getFailoverConfig(),
      });

      // Deliver pending auto-update automatically when reconnecting outside session and within window
      if (
        machine.updateStatus === 'pending' &&
        isAgentOutdated(machine.agentVersion) &&
        existingAdmins.size === 0 &&
        isInsideUpdateWindow()
      ) {
        setTimeout(() => {
          void dispatchAgentUpdate(machine.id);
        }, 2000);
      }

      if (existingAdmins.size > 0) {
        let resumeMonitorIndex = 0;
        let resumeQuality: QualityPreset = 'balanced';
        for (const adminConnId of existingAdmins) {
          const adm = admins.get(adminConnId);
          adm?.needsKeyframe.add(machineId);
          const existingSession = adm?.attachedSessions.get(machineId);
          if (existingSession) {
            resumeMonitorIndex = existingSession.monitorIndex;
            resumeQuality = existingSession.quality;
          }
        }
        safeSend(ws, {
          type: 'server:session_attach',
          monitorIndex: resumeMonitorIndex,
          quality: resumeQuality,
          allowDirty: computeAllowDirty(newAgentConn),
          hideRemoteCursor: computeHideRemoteCursor(newAgentConn),
          multiAdmin: newAgentConn.activeAdmins.size > 1,
          requireConsent: false,
        });
      }

      broadcastMachinesSnapshot();
      return;
    }

    const agentConn = agents.get(authenticatedMachineId);
    if (!agentConn) return;

    switch (msg.type) {
      case 'agent:heartbeat': {
        const monitors = Array.isArray(msg.monitors) ? (msg.monitors as MonitorInfo[]) : undefined;
        const current = getMachineById(authenticatedMachineId);
        if (current) {
          upsertMachineFromAgent({
            id: current.id,
            hostname: String(msg.hostname || current.hostname),
            os: String(msg.os || current.os),
            arch: String(msg.arch || current.arch),
            ipAddress: String(msg.localIp || current.ipAddress),
            windowsUser: String(msg.windowsUser ?? current.windowsUser),
            agentVersion: String(msg.agentVersion || current.agentVersion),
            monitors: monitors || current.monitors,
            status: agentConn.activeAdmins.size > 0 ? 'in_session' : 'online',
            locked: typeof msg.locked === 'boolean' ? msg.locked : current.locked,
          });
          updateMachineTelemetry(current.id, {
            macAddress: typeof msg.macAddress === 'string' ? msg.macAddress : null,
            freeDiskGb: typeof msg.freeDiskGb === 'number' ? msg.freeDiskGb : null,
            totalDiskGb: typeof msg.totalDiskGb === 'number' ? msg.totalDiskGb : null,
            diskUsedPct: typeof msg.diskUsedPct === 'number' ? msg.diskUsedPct : null,
            uptimeSec: typeof msg.uptimeSec === 'number' ? msg.uptimeSec : null,
          });
          broadcastMachinesSnapshot();
        }
        break;
      }

      case 'agent:session_consent': {
        const sessionId = String(msg.sessionId || '');
        const pending = agentConn.pendingConsents.get(sessionId);
        if (!pending) break;
        agentConn.pendingConsents.delete(sessionId);

        const adminConn = admins.get(pending.adminConnId);
        if (!adminConn) {
          if (agentConn.activeAdmins.size === 0 && agentConn.pendingConsents.size === 0) {
            safeSend(agentConn.socket, { type: 'server:session_detach' });
          }
          break;
        }
        adminConn.pendingConsents.delete(authenticatedMachineId);

        const accepted = Boolean(msg.accepted);
        if (accepted) {
          if (adminConn.socket.readyState !== WebSocket.OPEN) {
            if (agentConn.activeAdmins.size === 0 && agentConn.pendingConsents.size === 0) {
              safeSend(agentConn.socket, { type: 'server:session_detach' });
            }
            break;
          }

          adminConn.attachedSessions.set(authenticatedMachineId, {
            startedAt: Date.now(),
            monitorIndex: pending.monitorIndex,
            quality: pending.quality,
            hideRemoteCursor: pending.hideRemoteCursor,
          });
          adminConn.needsKeyframe.delete(authenticatedMachineId);
          agentConn.activeAdmins.add(adminConn.connectionId);
          setMachineStatus(authenticatedMachineId, 'in_session');

          const allowDirty = computeAllowDirty(agentConn);
          const hideRemoteCursor = computeHideRemoteCursor(agentConn);
          const multiAdmin = agentConn.activeAdmins.size > 1;
          if (!allowDirty || hideRemoteCursor || multiAdmin) {
            safeSend(agentConn.socket, {
              type: 'server:session_config',
              allowDirty,
              hideRemoteCursor,
              multiAdmin,
            });
          }

          broadcastMachinesSnapshot();
          const mInfo = getMachineById(authenticatedMachineId);
          insertAuditLog({
            id: crypto.randomUUID(),
            adminId: adminConn.admin.id,
            adminEmail: adminConn.admin.email,
            adminName: adminConn.admin.name,
            action: 'session_consent_accepted',
            machineId: authenticatedMachineId,
            machineHostname: mInfo?.hostname || authenticatedMachineId,
            details: 'Usuário local autorizou a sessão remota',
            ipAddress: adminConn.ipAddress,
          });
          safeSend(adminConn.socket, {
            type: 'session:started',
            machineId: authenticatedMachineId,
            monitorIndex: pending.monitorIndex,
            quality: pending.quality,
          });
        } else {
          const mInfo = getMachineById(authenticatedMachineId);
          insertAuditLog({
            id: crypto.randomUUID(),
            adminId: adminConn.admin.id,
            adminEmail: adminConn.admin.email,
            adminName: adminConn.admin.name,
            action: 'session_consent_refused',
            machineId: authenticatedMachineId,
            machineHostname: mInfo?.hostname || authenticatedMachineId,
            details: 'Usuário local recusou a sessão remota',
            ipAddress: adminConn.ipAddress,
          });
          const reason =
            typeof msg.reason === 'string' && msg.reason
              ? msg.reason
              : 'O usuário recusou a solicitação de acesso remoto.';
          safeSend(adminConn.socket, {
            type: 'session:error',
            machineId: authenticatedMachineId,
            error: reason,
          });
        }
        break;
      }

      case 'agent:thumbnail': {
        const dataUrl = typeof msg.dataUrl === 'string' ? msg.dataUrl : '';
        if (dataUrl.startsWith('data:image/')) {
          const updatedAt = new Date().toISOString();
          agentConn.lastThumbnail = dataUrl;
          agentConn.lastThumbnailAt = updatedAt;
          thumbnailCache.set(authenticatedMachineId, { dataUrl, updatedAt });
          for (const adminConn of admins.values()) {
            safeSend(adminConn.socket, {
              type: 'machine:thumbnail',
              machineId: authenticatedMachineId,
              dataUrl,
              updatedAt,
            });
          }
        }
        break;
      }

      case 'agent:frame': {
        const dataUrl = typeof msg.dataUrl === 'string' ? msg.dataUrl : '';
        if (!dataUrl.startsWith('data:image/')) return;
        const frame: FramePayload = {
          machineId: authenticatedMachineId,
          monitorIndex: Number(msg.monitorIndex || 0),
          width: Number(msg.width || 1280),
          height: Number(msg.height || 720),
          dataUrl,
          timestamp: Number(msg.timestamp || Date.now()),
          fps: typeof msg.fps === 'number' ? msg.fps : undefined,
        };
        const jsonOut = JSON.stringify({ type: 'session:frame', frame });
        for (const adminConnId of agentConn.activeAdmins) {
          const adminConn = admins.get(adminConnId);
          if (adminConn && adminConn.socket.readyState === WebSocket.OPEN) {
            if (adminConn.socket.bufferedAmount > 512 * 1024) continue;
            try {
              adminConn.socket.send(jsonOut);
            } catch {
              // ignore closing socket
            }
          }
        }
        break;
      }

      case 'agent:clipboard': {
        const text = typeof msg.text === 'string' ? msg.text : '';
        for (const adminConnId of agentConn.activeAdmins) {
          const adminConn = admins.get(adminConnId);
          if (adminConn) {
            safeSend(adminConn.socket, {
              type: 'session:clipboard',
              machineId: authenticatedMachineId,
              text,
            });
          }
        }
        break;
      }

      case 'agent:direct_endpoints': {
        if (agentConn.activeAdmins.size !== 1) break;
        const endpoints = Array.isArray(msg.endpoints)
          ? msg.endpoints.filter((e): e is string => typeof e === 'string' && e.length > 0 && e.length <= 64).slice(0, 6)
          : [];
        const directToken = typeof msg.token === 'string' ? msg.token : '';
        if (endpoints.length > 0 && directToken) {
          for (const adminConnId of agentConn.activeAdmins) {
            const adminConn = admins.get(adminConnId);
            if (adminConn) {
              safeSend(adminConn.socket, {
                type: 'session:direct_endpoints',
                machineId: authenticatedMachineId,
                endpoints,
                token: directToken,
              });
            }
          }
        }
        break;
      }

      case 'agent:session_rtt': {
        const rttMs = Math.max(1, Math.min(9999, Math.round(Number(msg.rttMs || 0))));
        if (rttMs > 0) {
          for (const adminConnId of agentConn.activeAdmins) {
            const adminConn = admins.get(adminConnId);
            if (adminConn) {
              safeSend(adminConn.socket, {
                type: 'session:rtt',
                machineId: authenticatedMachineId,
                rttMs,
              });
            }
          }
        }
        break;
      }

      case 'agent:stream_stats': {
        const mInfo = getMachineById(authenticatedMachineId);
        const host = mInfo?.hostname || authenticatedMachineId;
        const rawMode = String(msg.captureEngine || msg.mode || 'native');
        const captureEngine: CaptureEngine =
          rawMode === 'dxgi' || rawMode === 'gdi' || rawMode === 'ps1' ? rawMode : 'native';
        const fallbackReason =
          typeof msg.fallbackReason === 'string' && msg.fallbackReason ? msg.fallbackReason.slice(0, 80) : null;
        const avgCapMs = Math.max(0, Math.round(Number(msg.avgCapMs || 0)));
        const maxCapMs = Math.max(0, Math.round(Number(msg.maxCapMs || 0)));
        const rawCapMs =
          typeof msg.rawCapMs === 'number' && Number.isFinite(msg.rawCapMs) && msg.rawCapMs >= 0
            ? Math.round(msg.rawCapMs * 10) / 10
            : undefined;
        const fps = Math.max(0, Math.round(Number(msg.fps || 0) * 10) / 10);
        const rttMs = Math.max(0, Math.round(Number(msg.rttMs || 0)));
        const quality = (['low', 'balanced', 'high'].includes(String(msg.quality))
          ? String(msg.quality)
          : 'balanced') as QualityPreset;
        const direct = Boolean(msg.direct);

        const prevEngine = agentConn.captureEngine;
        agentConn.captureEngine = captureEngine;
        agentConn.captureMs = rawCapMs ?? avgCapMs;
        agentConn.captureFallbackReason = fallbackReason;

        const cursorHidden = typeof msg.cursorHidden === 'boolean' ? msg.cursorHidden : undefined;
        const statsPayload: SessionStreamStats = {
          machineId: authenticatedMachineId,
          captureEngine,
          avgCapMs,
          maxCapMs,
          rawCapMs,
          fps,
          rttMs,
          quality,
          direct,
          fallbackReason,
          cursorHidden,
        };
        for (const adminConnId of agentConn.activeAdmins) {
          const adminConn = admins.get(adminConnId);
          if (adminConn) {
            safeSend(adminConn.socket, {
              type: 'session:stream_stats',
              ...statsPayload,
            });
          }
        }
        if (prevEngine !== captureEngine) {
          broadcastMachinesSnapshot();
        }

        const fb = fallbackReason ? ` fb=${fallbackReason}` : '';
        const rawStr = rawCapMs !== undefined ? ` rawCap=${rawCapMs}ms` : '';
        console.log(
          `[vDesk stream] ${host} v${String(msg.version || '?')} mode=${captureEngine}${fb} direct=${direct} q=${quality} fps=${fps} idle=${Number(msg.unchanged || 0)} cap=${avgCapMs}/${maxCapMs}ms${rawStr} kb=${Number(msg.avgKb || 0)} rects=${Number(msg.avgRects || 0)} full=${Number(msg.fullPct || 0)}% rtt=${rttMs}ms cong=${Number(msg.cong || 0)} inf=${Number(msg.inFlight || 0)}`
        );
        break;
      }

      case 'agent:update_status': {
        const rawStatus = String(msg.status || 'idle');
        const allowed: AgentUpdateStatus[] = ['idle', 'pending', 'downloading', 'applying', 'ok', 'rollback', 'failed'];
        const status: AgentUpdateStatus = allowed.includes(rawStatus as AgentUpdateStatus)
          ? (rawStatus as AgentUpdateStatus)
          : 'failed';
        const targetVersion = String(msg.targetVersion || '');
        const message = String(msg.message || '');
        setMachineUpdateStatus(authenticatedMachineId, status, targetVersion, message);
        const mInfo = getMachineById(authenticatedMachineId);
        insertAuditLog({
          id: crypto.randomUUID(),
          adminId: 'system',
          adminEmail: 'system@vdesk.local',
          adminName: 'Auto-Update',
          action: status === 'rollback' ? 'agent_update_rollback' : `agent_update_${status}`,
          machineId: authenticatedMachineId,
          machineHostname: mInfo?.hostname || authenticatedMachineId,
          details: `${targetVersion ? `v${targetVersion}: ` : ''}${message}`,
          ipAddress,
        });
        console.log(
          `[vDesk update] ${mInfo?.hostname || authenticatedMachineId} status=${status} target=${targetVersion || '?'} msg=${message}`
        );
        broadcastMachinesSnapshot();
        break;
      }

      case 'agent:playbook_result': {
        const runId = String(msg.runId || '');
        if (!runId) break;
        const timerKey = `${runId}:${authenticatedMachineId}`;
        const t = activePlaybookTimers.get(timerKey);
        if (t) {
          clearTimeout(t);
          activePlaybookTimers.delete(timerKey);
        }
        const rawSt = String(msg.status || 'error');
        const st = rawSt === 'ok' || rawSt === 'timeout' ? rawSt : 'error';
        const summary = String(msg.outputSummary || '');
        markPlaybookResult(runId, authenticatedMachineId, st, summary);
        break;
      }

      case 'agent:fs_list_result':
        forwardAgentReplyToAdmin(agentConn, msg, 'session:fs_list_result');
        break;

      case 'agent:fs_download_result':
        forwardAgentReplyToAdmin(agentConn, msg, 'session:fs_download_result');
        break;

      case 'agent:fs_action_result':
        forwardAgentReplyToAdmin(agentConn, msg, 'session:fs_action_result');
        break;

      case 'agent:exec_result':
        forwardAgentReplyToAdmin(agentConn, msg, 'session:exec_result');
        break;

      case 'agent:processes_result':
        forwardAgentReplyToAdmin(agentConn, msg, 'session:processes_result');
        break;

      default:
        break;
    }
  });

  ws.on('close', (code) => {
    clearTimeout(authTimeout);
    if (!authenticatedMachineId) return;
    const machineId = authenticatedMachineId;
    const current = agents.get(machineId);
    if (current && current.socket === ws) {
      agents.delete(machineId);
      const shouldGraceHold =
        code !== 4000 && (current.activeAdmins.size > 0 || current.pendingConsents.size > 0);
      if (shouldGraceHold) {
        const prevTimer = pendingAgentReconnects.get(machineId);
        if (prevTimer) clearTimeout(prevTimer.timer);
        const timer = setTimeout(() => {
          const held = pendingAgentReconnects.get(machineId);
          if (!held) return;
          pendingAgentReconnects.delete(machineId);
          if (agents.has(machineId)) return;
          for (const adminConnId of held.activeAdmins) {
            const adminConn = admins.get(adminConnId);
            if (adminConn) {
              adminConn.attachedSessions.delete(machineId);
              adminConn.needsKeyframe.delete(machineId);
              safeSend(adminConn.socket, {
                type: 'session:ended',
                machineId,
                reason: 'A estação remota desconectou-se.',
              });
            }
          }
          for (const pending of held.pendingConsents.values()) {
            const adminConn = admins.get(pending.adminConnId);
            if (adminConn) {
              adminConn.pendingConsents.delete(machineId);
              safeSend(adminConn.socket, {
                type: 'session:error',
                machineId,
                error: 'A estação remota desconectou-se antes de responder à solicitação.',
              });
            }
          }
          setMachineStatus(machineId, 'offline');
          broadcastMachinesSnapshot();
        }, 3500);
        pendingAgentReconnects.set(machineId, {
          activeAdmins: new Set(current.activeAdmins),
          pendingConsents: new Map(current.pendingConsents),
          lastThumbnail: current.lastThumbnail,
          lastThumbnailAt: current.lastThumbnailAt,
          timer,
        });
        return;
      }

      for (const adminConnId of current.activeAdmins) {
        const adminConn = admins.get(adminConnId);
        if (adminConn) {
          adminConn.attachedSessions.delete(machineId);
          adminConn.needsKeyframe.delete(machineId);
          safeSend(adminConn.socket, {
            type: 'session:ended',
            machineId,
            reason: 'A estação remota desconectou-se.',
          });
        }
      }
      for (const pending of current.pendingConsents.values()) {
        const adminConn = admins.get(pending.adminConnId);
        if (adminConn) {
          adminConn.pendingConsents.delete(machineId);
          safeSend(adminConn.socket, {
            type: 'session:error',
            machineId,
            error: 'A estação remota desconectou-se antes de responder à solicitação.',
          });
        }
      }
      setMachineStatus(machineId, 'offline');
      broadcastMachinesSnapshot();
    }
  });
}

function handleAdminConnection(ws: WebSocket, req: IncomingMessage): void {
  const ipAddress = getClientIp(req);
  const connectionId = `adm-ws-${crypto.randomUUID()}`;
  let adminConn: ConnectedAdmin | null = null;

  const authTimeout = setTimeout(() => {
    if (!adminConn) {
      ws.close(4001, 'Admin authentication timeout');
    }
  }, 8000);

  ws.on('pong', () => {
    if (adminConn) adminConn.isAlive = true;
  });

  ws.on('message', (raw) => {
    if (adminConn) adminConn.isAlive = true;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    } catch {
      return;
    }

    if (!adminConn) {
      if (msg.type !== 'admin:auth') {
        ws.close(4003, 'Admin authentication required');
        return;
      }
      const token = typeof msg.token === 'string' ? msg.token : '';
      const verified = verifyAdminToken(token);
      if (!verified || verified.role !== 'admin') {
        safeSend(ws, { type: 'server:auth_error', error: 'Permissão negada. Apenas Administradores de TI.' });
        ws.close(4003, 'Forbidden');
        return;
      }

      clearTimeout(authTimeout);
      adminConn = {
        connectionId,
        admin: verified,
        socket: ws,
        ipAddress,
        isAlive: true,
        binaryFrames: Boolean(msg.binaryFrames),
        attachedSessions: new Map(),
        pendingConsents: new Map(),
        needsKeyframe: new Set(),
      };
      admins.set(connectionId, adminConn);
      safeSend(ws, {
        type: 'server:auth_ok',
        admin: verified,
        machines: getEnrichedMachines(),
      });
      return;
    }

    switch (msg.type) {
      case 'admin:session_start': {
        const requestedTarget = String(msg.accessCode || msg.machineId || '').trim();
        const machine = getMachineByAccessCode(requestedTarget);
        const machineId = machine ? machine.id : String(msg.machineId || '').trim();
        const existingSess = adminConn.attachedSessions.get(machineId);
        const monitorIndex =
          typeof msg.monitorIndex === 'number'
            ? msg.monitorIndex
            : existingSess
              ? existingSess.monitorIndex
              : 0;
        const quality = (['low', 'balanced', 'high'].includes(String(msg.quality))
          ? String(msg.quality)
          : existingSess
            ? existingSess.quality
            : 'balanced') as QualityPreset;

        const agentConn = machineId ? agents.get(machineId) : undefined;
        if (!machine) {
          safeSend(ws, {
            type: 'session:error',
            machineId,
            error: 'ID de acesso não encontrado. Confira os 9 dígitos exibidos na estação.',
          });
          return;
        }
        if (!agentConn) {
          safeSend(ws, {
            type: 'session:error',
            machineId,
            error: `Estação ${machine.accessCode ? `${formatAccessCode(machine.accessCode)} · ` : ''}${machine.hostname} está offline no momento.`,
          });
          return;
        }

        const alreadyAttached = adminConn.attachedSessions.has(machineId);
        const hideRemoteCursor = Boolean(msg.hideRemoteCursor);
        const requestedConsent =
          typeof msg.requireConsent === 'boolean'
            ? msg.requireConsent || machine.requireConsent
            : machine.requireConsent;
        const mustAskConsent = !alreadyAttached && agentConn.activeAdmins.size === 0 && requestedConsent;

        if (mustAskConsent) {
          // Cancel previous pending request from this admin if re-initiating
          const existingPending = adminConn.pendingConsents.get(machineId);
          if (existingPending) {
            agentConn.pendingConsents.delete(existingPending.sessionId);
            adminConn.pendingConsents.delete(machineId);
          }

          const sessionId = crypto.randomUUID();
          agentConn.pendingConsents.set(sessionId, {
            sessionId,
            adminConnId: connectionId,
            monitorIndex,
            quality,
            hideRemoteCursor,
          });
          adminConn.pendingConsents.set(machineId, {
            sessionId,
            startedAt: Date.now(),
            monitorIndex,
            quality,
            hideRemoteCursor,
          });

          safeSend(ws, {
            type: 'session:consent_pending',
            machineId,
            adminName: adminConn.admin.name,
          });
          safeSend(agentConn.socket, {
            type: 'server:session_attach',
            sessionId,
            monitorIndex,
            quality,
            allowDirty: computeAllowDirty(agentConn) && adminConn.binaryFrames,
            hideRemoteCursor,
            multiAdmin: agentConn.activeAdmins.size > 0,
            adminName: adminConn.admin.name,
            requireConsent: true,
          });
          break;
        }

        adminConn.attachedSessions.set(machineId, {
          startedAt: Date.now(),
          monitorIndex,
          quality,
          hideRemoteCursor,
        });
        adminConn.needsKeyframe.delete(machineId);
        agentConn.activeAdmins.add(connectionId);
        setMachineStatus(machineId, 'in_session');
        if (!alreadyAttached) {
          insertAuditLog({
            id: crypto.randomUUID(),
            adminId: adminConn.admin.id,
            adminEmail: adminConn.admin.email,
            adminName: adminConn.admin.name,
            action: 'session_started',
            machineId,
            machineHostname: machine.hostname,
            details: `Sessão iniciada (monitor=${monitorIndex}, quality=${quality}, consent=false)`,
            ipAddress: adminConn.ipAddress,
          });
        }

        safeSend(agentConn.socket, {
          type: 'server:session_attach',
          monitorIndex,
          quality,
          allowDirty: computeAllowDirty(agentConn),
          hideRemoteCursor: computeHideRemoteCursor(agentConn),
          multiAdmin: agentConn.activeAdmins.size > 1,
          adminName: adminConn.admin.name,
          requireConsent: false,
        });

        broadcastMachinesSnapshot();
        safeSend(ws, {
          type: 'session:started',
          machineId,
          accessCode: machine.accessCode,
          monitorIndex,
          quality,
        });
        break;
      }

      case 'admin:session_end': {
        const machineId = String(msg.machineId || '');
        detachAdminFromMachine(adminConn, machineId);
        break;
      }

      case 'admin:session_config': {
        const machineId = String(msg.machineId || '');
        const session = adminConn.attachedSessions.get(machineId);
        if (!session) return;

        if (typeof msg.monitorIndex === 'number') session.monitorIndex = msg.monitorIndex;
        if (typeof msg.quality === 'string' && ['low', 'balanced', 'high'].includes(msg.quality)) {
          session.quality = msg.quality as QualityPreset;
        }
        if (typeof msg.hideRemoteCursor === 'boolean') {
          session.hideRemoteCursor = msg.hideRemoteCursor;
        }

        const agentConn = agents.get(machineId);
        if (!agentConn) return;

        safeSend(agentConn.socket, {
          type: 'server:session_config',
          monitorIndex: session.monitorIndex,
          quality: session.quality,
          allowDirty: computeAllowDirty(agentConn),
          hideRemoteCursor: computeHideRemoteCursor(agentConn),
          multiAdmin: agentConn.activeAdmins.size > 1,
        });
        break;
      }

      case 'admin:request_keyframe': {
        const machineId = String(msg.machineId || '');
        if (!adminConn.attachedSessions.has(machineId)) return;
        const agentConn = agents.get(machineId);
        if (agentConn) {
          requestAgentKeyframe(agentConn);
        }
        break;
      }

      case 'admin:ping': {
        safeSend(ws, { type: 'server:pong', ts: typeof msg.ts === 'number' ? msg.ts : 0 });
        break;
      }

      case 'admin:frame_ack': {
        const machineId = String(msg.machineId || '');
        if (!adminConn.attachedSessions.has(machineId)) return;
        const agentConn = agents.get(machineId);
        if (agentConn) {
          const congested =
            Boolean(msg.congested) ||
            ws.bufferedAmount > 320 * 1024 ||
            agentConn.socket.bufferedAmount > 320 * 1024;
          safeSend(agentConn.socket, { type: 'server:frame_ack', ts: msg.ts || 0, congested });
        }
        break;
      }

      case 'admin:input': {
        const machineId = String(msg.machineId || '');
        if (!adminConn.attachedSessions.has(machineId)) return;
        const agentConn = agents.get(machineId);
        if (!agentConn) return;
        const event = msg.event as RemoteInputEvent;
        if (!event || typeof event !== 'object') return;

        safeSend(agentConn.socket, { type: 'server:input', event });
        if (event.type === 'special_key' && event.combo === 'win_l') {
          setMachineStatus(machineId, 'in_session', true);
          broadcastMachinesSnapshot();
        }
        break;
      }

      case 'admin:fs_list':
      case 'admin:fs_download':
      case 'admin:fs_upload':
      case 'admin:fs_delete':
      case 'admin:fs_mkdir':
      case 'admin:fs_open':
      case 'admin:exec':
      case 'admin:processes_list':
      case 'admin:process_kill': {
        const machineId = String(msg.machineId || '');
        if (!adminConn.attachedSessions.has(machineId)) return;
        const agentConn = agents.get(machineId);
        if (!agentConn) return;
        if (
          msg.type === 'admin:exec' ||
          msg.type === 'admin:fs_download' ||
          msg.type === 'admin:fs_upload' ||
          msg.type === 'admin:fs_delete' ||
          msg.type === 'admin:fs_mkdir' ||
          msg.type === 'admin:process_kill'
        ) {
          const mInfo = getMachineById(machineId);
          const detail =
            msg.type === 'admin:exec'
              ? String(msg.command || '').slice(0, 240)
              : msg.type === 'admin:process_kill'
                ? `PID=${String(msg.pid || '')}`
                : String(msg.path || msg.remotePath || '');
          insertAuditLog({
            id: crypto.randomUUID(),
            adminId: adminConn.admin.id,
            adminEmail: adminConn.admin.email,
            adminName: adminConn.admin.name,
            action: msg.type.replace('admin:', ''),
            machineId,
            machineHostname: mInfo?.hostname || machineId,
            details: detail,
            ipAddress: adminConn.ipAddress,
          });
        }
        const serverType = msg.type.replace('admin:', 'server:');
        safeSend(agentConn.socket, {
          ...msg,
          type: serverType,
          targetAdminId: connectionId,
        });
        break;
      }

      case 'admin:batch_action': {
        const machineIds = Array.isArray(msg.machineIds) ? msg.machineIds.map(String) : [];
        const action = String(msg.action || '') as BatchActionType;
        const message = typeof msg.message === 'string' ? msg.message.slice(0, 400) : '';

        for (const machineId of machineIds) {
          const agentConn = agents.get(machineId);
          const machine = getMachineById(machineId);
          if (!agentConn || !machine) continue;

          if (action === 'lock') {
            setMachineStatus(machineId, agentConn.activeAdmins.size > 0 ? 'in_session' : 'online', true);
          } else if (action === 'unlock') {
            setMachineStatus(machineId, agentConn.activeAdmins.size > 0 ? 'in_session' : 'online', false);
          }

          safeSend(agentConn.socket, {
            type: 'server:command',
            action,
            message,
            adminName: adminConn.admin.name,
          });
        }
        broadcastMachinesSnapshot();
        break;
      }

      default:
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimeout);
    if (!adminConn) return;
    const machineIds = new Set<string>([
      ...Array.from(adminConn.attachedSessions.keys()),
      ...Array.from(adminConn.pendingConsents.keys()),
    ]);
    for (const machineId of machineIds) {
      detachAdminFromMachine(adminConn, machineId);
    }
    admins.delete(connectionId);
  });
}

function detachAdminFromMachine(adminConn: ConnectedAdmin, machineId: string): void {
  const session = adminConn.attachedSessions.get(machineId);
  const pending = adminConn.pendingConsents.get(machineId);
  if (!session && !pending) return;

  adminConn.attachedSessions.delete(machineId);
  adminConn.pendingConsents.delete(machineId);
  adminConn.needsKeyframe.delete(machineId);

  if (session) {
    const durationSec = Math.max(0, Math.round((Date.now() - session.startedAt) / 1000));
    const mInfo = getMachineById(machineId);
    insertAuditLog({
      id: crypto.randomUUID(),
      adminId: adminConn.admin.id,
      adminEmail: adminConn.admin.email,
      adminName: adminConn.admin.name,
      action: 'session_ended',
      machineId,
      machineHostname: mInfo?.hostname || machineId,
      details: `Duração: ${durationSec}s`,
      ipAddress: adminConn.ipAddress,
    });
  }

  const agentConn = agents.get(machineId);

  if (agentConn) {
    agentConn.activeAdmins.delete(adminConn.connectionId);
    if (pending) {
      agentConn.pendingConsents.delete(pending.sessionId);
    }

    if (agentConn.activeAdmins.size === 0 && agentConn.pendingConsents.size === 0) {
      safeSend(agentConn.socket, { type: 'server:session_detach' });
      setMachineStatus(machineId, 'online');
      if (agentConn.pendingUpdateForce !== null && agentConn.pendingUpdateForce !== undefined) {
        const force = agentConn.pendingUpdateForce;
        agentConn.pendingUpdateForce = null;
        void dispatchAgentUpdate(machineId, { forceOutsideWindow: force });
      }
    } else if (agentConn.activeAdmins.size > 0) {
      safeSend(agentConn.socket, {
        type: 'server:session_config',
        allowDirty: computeAllowDirty(agentConn),
        hideRemoteCursor: computeHideRemoteCursor(agentConn),
        multiAdmin: agentConn.activeAdmins.size > 1,
      });
    }
  }

  broadcastMachinesSnapshot();
}
