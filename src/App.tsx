import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AdminUser,
  AgentUpdateWindowConfig,
  AlertRecord,
  AlertRuleConfig,
  BatchActionType,
  FailoverConfig,
  FramePayload,
  GroupRecord,
  MachineRecord,
  NetworkDeviceRecord,
  NetworkSubnetInfo,
  QualityPreset,
  RemoteFileDownloadResult,
  RemoteFsActionResult,
  RemoteFsListResult,
  RemoteInputEvent,
  RemoteProcessListResult,
  RemoteTerminalResult,
  SessionStreamStats,
} from '../shared/protocol.ts';
import { AuditLogView } from './components/AuditLogView.tsx';
import { AuthGate } from './components/AuthGate.tsx';
import { DownloadStationView } from './components/DownloadStationView.tsx';
import { NetworkDiscoveryView } from './components/NetworkDiscoveryView.tsx';
import { PlaybooksView } from './components/PlaybooksView.tsx';
import { type BinaryFramePacket, RemoteSessionView } from './components/RemoteSessionView.tsx';
import { type NavSection, Sidebar } from './components/Sidebar.tsx';
import { SplashScreen } from './components/SplashScreen.tsx';
import { TeamManagementView } from './components/TeamManagementView.tsx';
import { TestEndpointAgent } from './components/TestEndpointAgent.tsx';
import { WorkstationGrid } from './components/WorkstationGrid.tsx';

const SECTION_META: Record<NavSection, { title: string; subtitle: string }> = {
  grid: {
    title: 'Grade ao Vivo',
    subtitle: 'Monitoramento simultâneo e acesso direto às estações vDesk',
  },
  inventory: {
    title: 'Estações de Trabalho',
    subtitle: 'Inventário de máquinas conectadas ao servidor',
  },
  network: {
    title: 'PCs na Rede da Empresa',
    subtitle: 'Computadores detectados na rede corporativa e acesso imediato',
  },
  playbooks: {
    title: 'Playbooks de Correção',
    subtitle: 'Ações padronizadas com um clique, scripts customizados e execução agendada',
  },
  team: {
    title: 'Equipe de TI',
    subtitle: 'Administradores de TI autorizados a operar o vDesk',
  },
  audit: {
    title: 'Auditoria e Segurança',
    subtitle: 'Registro completo de acessos, sessões remotas, comandos e alterações administrativas',
  },
  download: {
    title: 'Baixar vDesk para Estações',
    subtitle: 'Instalador pronto para executar nas máquinas — sem chave, sem IP e com controle flexível',
  },
};

export default function App() {
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [splashMode, setSplashMode] = useState<'entrance' | 'loop' | null>('entrance');
  const [needsSetup, setNeedsSetup] = useState(false);
  const [setupRequiresPasscode, setSetupRequiresPasscode] = useState(false);
  const [enrollmentKeyRequired, setEnrollmentKeyRequired] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [admin, setAdmin] = useState<AdminUser | null>(null);

  const [activeSection, setActiveSection] = useState<NavSection>('grid');
  const [machines, setMachines] = useState<MachineRecord[]>([]);
  const [groups, setGroups] = useState<GroupRecord[]>([]);
  const [adminsList, setAdminsList] = useState<AdminUser[]>([]);
  const [networkSubnets, setNetworkSubnets] = useState<NetworkSubnetInfo[]>([]);
  const [networkDevices, setNetworkDevices] = useState<NetworkDeviceRecord[]>([]);
  const [networkScanning, setNetworkScanning] = useState(false);
  const [networkError, setNetworkError] = useState<string | null>(null);
  const [isWindowsServer, setIsWindowsServer] = useState(false);
  const [latestAgentVersion, setLatestAgentVersion] = useState<string>('');
  const [updateWindow, setUpdateWindow] = useState<AgentUpdateWindowConfig>({
    enabled: false,
    startHour: 2,
    endHour: 5,
  });
  const [failoverConfig, setFailoverConfig] = useState<FailoverConfig>({
    backupServerUrls: [],
    failoverDelayMs: 30000,
    primaryDwellMs: 60000,
  });
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [alertRules, setAlertRules] = useState<AlertRuleConfig>({
    offlineMinutes: 30,
    businessHourStart: 8,
    businessHourEnd: 18,
    diskPctThreshold: 85,
    alertOutdated: true,
    alertUpdateFail: true,
    alertOnBackup: true,
  });

  const [activeSessionMachineId, setActiveSessionMachineId] = useState<string | null>(null);
  const [consentPending, setConsentPending] = useState(false);
  const [latestFrame, setLatestFrame] = useState<FramePayload | null>(null);
  const [sessionRttMs, setSessionRttMs] = useState<number | null>(null);
  const [sessionStreamStats, setSessionStreamStats] = useState<SessionStreamStats | null>(null);
  const [remoteClipboard, setRemoteClipboard] = useState<string | null>(null);
  const [fsListResult, setFsListResult] = useState<RemoteFsListResult | null>(null);
  const [fsDownloadResult, setFsDownloadResult] = useState<RemoteFileDownloadResult | null>(null);
  const [fsActionResult, setFsActionResult] = useState<RemoteFsActionResult | null>(null);
  const [terminalResults, setTerminalResults] = useState<RemoteTerminalResult[]>([]);
  const [processListResult, setProcessListResult] = useState<RemoteProcessListResult | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const adminWsRef = useRef<WebSocket | null>(null);
  const directSessionWsRef = useRef<{ machineId: string; ws: WebSocket } | null>(null);
  const directProbeCancelsRef = useRef<Array<() => void>>([]);
  const frameHandlerRef = useRef<((pkt: BinaryFramePacket) => void) | null>(null);
  const pendingBinaryFrameRef = useRef<BinaryFramePacket | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const activeSessionMonitorRef = useRef<number>(0);
  const activeSessionQualityRef = useRef<QualityPreset>('balanced');
  const activeSectionRef = useRef<NavSection>('grid');

  const closeDirectSession = useCallback(() => {
    for (const cancel of directProbeCancelsRef.current) {
      try {
        cancel();
      } catch {
        // ignore
      }
    }
    directProbeCancelsRef.current = [];
    const cur = directSessionWsRef.current;
    directSessionWsRef.current = null;
    if (cur) {
      try {
        cur.ws.onclose = null;
        cur.ws.onerror = null;
        cur.ws.close(1000, 'Direct session closed');
      } catch {
        // ignore
      }
    }
  }, []);

  const getSessionTransport = useCallback((machineId: string | null): WebSocket | null => {
    if (
      machineId &&
      directSessionWsRef.current &&
      directSessionWsRef.current.machineId === machineId &&
      directSessionWsRef.current.ws.readyState === WebSocket.OPEN
    ) {
      return directSessionWsRef.current.ws;
    }
    if (adminWsRef.current && adminWsRef.current.readyState === WebSocket.OPEN) {
      return adminWsRef.current;
    }
    return null;
  }, []);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionMachineId;
  }, [activeSessionMachineId]);

  useEffect(() => {
    activeSectionRef.current = activeSection;
  }, [activeSection]);

  useEffect(() => {
    fetch('/api/auth/status')
      .then((r) => r.json())
      .then((data: { needsSetup: boolean; setupRequiresPasscode?: boolean; enrollmentKeyRequired?: boolean }) => {
        setNeedsSetup(Boolean(data.needsSetup));
        setSetupRequiresPasscode(Boolean(data.setupRequiresPasscode));
        setEnrollmentKeyRequired(Boolean(data.enrollmentKeyRequired));
      })
      .catch(() => {})
      .finally(() => setCheckingAuth(false));
  }, []);

  const authFetch = useCallback(
    async (url: string, options: RequestInit = {}) => {
      if (!token) throw new Error('Não autenticado');
      return fetch(url, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          ...(options.headers || {}),
        },
      });
    },
    [token]
  );

  const loadInitialData = useCallback(async () => {
    if (!token) return;
    try {
      const [mRes, admRes, nRes, capRes, updRes, foRes, altRes] = await Promise.all([
        authFetch('/api/machines'),
        authFetch('/api/admins'),
        authFetch('/api/network/devices'),
        authFetch('/api/download/capabilities'),
        authFetch('/api/agent/update-manifest'),
        authFetch('/api/settings/failover'),
        authFetch('/api/alerts'),
      ]);

      if (mRes.ok) {
        const mData = (await mRes.json()) as { machines: MachineRecord[]; groups: GroupRecord[] };
        setMachines(mData.machines);
        setGroups(mData.groups);
      }
      if (admRes.ok) {
        const admData = (await admRes.json()) as { admins: AdminUser[] };
        setAdminsList(admData.admins);
      }
      if (nRes.ok) {
        const nData = (await nRes.json()) as {
          subnets: NetworkSubnetInfo[];
          devices: NetworkDeviceRecord[];
        };
        setNetworkSubnets(nData.subnets);
        setNetworkDevices(nData.devices);
      }
      if (capRes.ok) {
        const capData = (await capRes.json()) as { isWindowsServer?: boolean };
        setIsWindowsServer(Boolean(capData.isWindowsServer));
      }
      if (updRes.ok) {
        const updData = (await updRes.json()) as {
          latestVersion?: string;
          window?: AgentUpdateWindowConfig;
        };
        if (updData.latestVersion) setLatestAgentVersion(updData.latestVersion);
        if (updData.window) setUpdateWindow(updData.window);
      }
      if (foRes.ok) {
        const foData = (await foRes.json()) as { failover?: FailoverConfig };
        if (foData.failover) setFailoverConfig(foData.failover);
      }
      if (altRes.ok) {
        const altData = (await altRes.json()) as { alerts?: AlertRecord[]; rules?: AlertRuleConfig };
        if (Array.isArray(altData.alerts)) setAlerts(altData.alerts);
        if (altData.rules) setAlertRules(altData.rules);
      }
    } catch {
      // handled gracefully
    }
  }, [token, authFetch]);

  useEffect(() => {
    if (!token || !admin) return;
    void loadInitialData();

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    const textDecoder = new TextDecoder('utf-8');

    const handleBinaryFrameBuffer = (buf: ArrayBuffer) => {
      if (buf.byteLength <= 23) return;
      const bytes = new Uint8Array(buf);
      if (bytes[0] !== 0x41 || bytes[1] !== 0x4c || bytes[2] !== 0x46 || (bytes[3] !== 0x31 && bytes[3] !== 0x32)) {
        return;
      }
      const isDelta = bytes[3] === 0x32;
      const hdrLen = isDelta ? 39 : 23;
      if (bytes.length <= hdrLen) return;
      const view = new DataView(buf);
      const idLen = view.getUint16(5, true);
      const jpegOff = hdrLen + idLen;
      if (jpegOff >= bytes.length) return;
      const width = view.getUint32(7, true);
      const height = view.getUint32(11, true);
      const timestamp = view.getFloat64(15, true);
      const rx = isDelta ? view.getUint32(23, true) : 0;
      const ry = isDelta ? view.getUint32(27, true) : 0;
      const rw = isDelta ? view.getUint32(31, true) : width;
      const rh = isDelta ? view.getUint32(35, true) : height;
      const machineId = textDecoder.decode(bytes.subarray(hdrLen, jpegOff));
      if (machineId && machineId === activeSessionIdRef.current) {
        const pkt: BinaryFramePacket = {
          machineId,
          monitorIndex: bytes[4],
          width,
          height,
          rx,
          ry,
          rw,
          rh,
          isFull: !isDelta,
          timestamp,
          jpegBytes: bytes.subarray(jpegOff),
        };
        if (frameHandlerRef.current) {
          frameHandlerRef.current(pkt);
        } else if (pkt.isFull || !pendingBinaryFrameRef.current || pendingBinaryFrameRef.current.machineId !== machineId) {
          pendingBinaryFrameRef.current = pkt;
        }
      }
    };

    const connectAdminWs = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/admin`);
      ws.binaryType = 'arraybuffer';
      adminWsRef.current = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'admin:auth', token, binaryFrames: true }));
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'admin:ping' }));
            } catch {
              // ignore
            }
          }
        }, 20000);
      };

      ws.onmessage = (evt) => {
        if (evt.data instanceof ArrayBuffer) {
          handleBinaryFrameBuffer(evt.data);
          return;
        }

        const msg = JSON.parse(evt.data as string) as Record<string, unknown>;
        switch (msg.type) {
          case 'server:auth_ok': {
            if (Array.isArray(msg.machines)) {
              setMachines(msg.machines as MachineRecord[]);
            }
            if (activeSessionIdRef.current && ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'admin:session_start',
                  machineId: activeSessionIdRef.current,
                  monitorIndex: activeSessionMonitorRef.current,
                  quality: activeSessionQualityRef.current,
                  requireConsent: false,
                })
              );
            }
            break;
          }
          case 'machines:snapshot': {
            if (Array.isArray(msg.machines)) {
              setMachines(msg.machines as MachineRecord[]);
            }
            if (activeSectionRef.current === 'network' && !activeSessionIdRef.current) {
              void authFetch('/api/network/devices')
                .then((r) => (r.ok ? r.json() : null))
                .then((nData: { subnets: NetworkSubnetInfo[]; devices: NetworkDeviceRecord[] } | null) => {
                  if (nData) {
                    setNetworkSubnets(nData.subnets);
                    setNetworkDevices(nData.devices);
                  }
                })
                .catch(() => {});
            }
            break;
          }
          case 'machine:thumbnail': {
            const machineId = String(msg.machineId || '');
            const dataUrl = String(msg.dataUrl || '');
            const updatedAt = String(msg.updatedAt || '');
            setMachines((prev) =>
              prev.map((m) =>
                m.id === machineId
                  ? { ...m, thumbnailDataUrl: dataUrl, thumbnailUpdatedAt: updatedAt }
                  : m
              )
            );
            break;
          }
          case 'session:consent_pending': {
            setConsentPending(true);
            break;
          }
          case 'session:started': {
            setConsentPending(false);
            break;
          }
          case 'session:frame': {
            const frame = msg.frame as FramePayload;
            setConsentPending(false);
            setLatestFrame(frame);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'admin:frame_ack',
                  machineId: frame.machineId,
                  ts: frame.timestamp,
                })
              );
            }
            break;
          }
          case 'session:clipboard': {
            setRemoteClipboard(String(msg.text || ''));
            break;
          }
          case 'session:rtt': {
            if (String(msg.machineId || '') === activeSessionIdRef.current && typeof msg.rttMs === 'number') {
              setSessionRttMs(Math.max(1, Math.round(msg.rttMs)));
            }
            break;
          }
          case 'session:stream_stats': {
            if (String(msg.machineId || '') === activeSessionIdRef.current) {
              setSessionStreamStats(msg as unknown as SessionStreamStats);
            }
            break;
          }
          case 'session:fs_list_result': {
            setFsListResult(msg as unknown as RemoteFsListResult);
            break;
          }
          case 'session:fs_download_result': {
            setFsDownloadResult(msg as unknown as RemoteFileDownloadResult);
            break;
          }
          case 'session:fs_action_result': {
            setFsActionResult(msg as unknown as RemoteFsActionResult);
            break;
          }
          case 'session:exec_result': {
            setTerminalResults((prev) => [...prev.slice(-39), msg as unknown as RemoteTerminalResult]);
            break;
          }
          case 'session:processes_result': {
            setProcessListResult(msg as unknown as RemoteProcessListResult);
            break;
          }
          case 'session:direct_endpoints': {
            if (window.location.protocol !== 'http:') break;
            const targetMachineId = String(msg.machineId || '');
            const endpoints = Array.isArray(msg.endpoints)
              ? msg.endpoints.filter((e): e is string => typeof e === 'string' && e.length > 0)
              : [];
            const directToken = typeof msg.token === 'string' ? msg.token : '';
            if (!targetMachineId || targetMachineId !== activeSessionIdRef.current || endpoints.length === 0 || !directToken) {
              break;
            }

            closeDirectSession();
            let settled = false;
            const probes: WebSocket[] = [];
            const abortTimers: number[] = [];

            const cleanupProbe = (probe: WebSocket) => {
              try {
                probe.onopen = null;
                probe.onmessage = null;
                probe.onerror = null;
                probe.onclose = null;
                if (probe.readyState === WebSocket.CONNECTING || probe.readyState === WebSocket.OPEN) {
                  probe.close(1000, 'Probe cancelled');
                }
              } catch {
                // ignore
              }
            };

            const masterCancel = () => {
              settled = true;
              for (const t of abortTimers) window.clearTimeout(t);
              for (const p of probes) cleanupProbe(p);
            };
            directProbeCancelsRef.current.push(masterCancel);

            const globalTimer = window.setTimeout(() => {
              if (!settled) {
                settled = true;
                for (const p of probes) cleanupProbe(p);
              }
            }, 1250);
            abortTimers.push(globalTimer);

            for (const ep of endpoints.slice(0, 6)) {
              let probe: WebSocket;
              try {
                probe = new WebSocket(`ws://${ep}/?token=${encodeURIComponent(directToken)}`);
                probe.binaryType = 'arraybuffer';
              } catch {
                continue;
              }
              probes.push(probe);

              probe.onopen = () => {
                if (settled || disposed || activeSessionIdRef.current !== targetMachineId) {
                  cleanupProbe(probe);
                  return;
                }
                settled = true;
                for (const t of abortTimers) window.clearTimeout(t);
                for (const other of probes) {
                  if (other !== probe) cleanupProbe(other);
                }
                directProbeCancelsRef.current = [];
                directSessionWsRef.current = { machineId: targetMachineId, ws: probe };

                probe.onmessage = (directEvt) => {
                  if (directEvt.data instanceof ArrayBuffer) {
                    handleBinaryFrameBuffer(directEvt.data);
                  }
                };
                probe.onclose = () => {
                  if (directSessionWsRef.current?.ws === probe) {
                    directSessionWsRef.current = null;
                  }
                };
                probe.onerror = () => {
                  if (directSessionWsRef.current?.ws === probe) {
                    directSessionWsRef.current = null;
                  }
                };
              };

              probe.onerror = () => {
                if (!settled) cleanupProbe(probe);
              };
            }
            break;
          }
          case 'session:ended':
          case 'session:error': {
            closeDirectSession();
            activeSessionIdRef.current = null;
            pendingBinaryFrameRef.current = null;
            setConsentPending(false);
            setActiveSessionMachineId(null);
            setLatestFrame(null);
            setSessionRttMs(null);
    setSessionStreamStats(null);
    setSessionStreamStats(null);
            setSessionStreamStats(null);
            if (typeof msg.error === 'string' || typeof msg.reason === 'string') {
              setSessionError(String(msg.error || msg.reason));
              setTimeout(() => setSessionError(null), 5000);
            }
            break;
          }
          default:
            break;
        }
      };

      ws.onclose = () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        if (adminWsRef.current === ws) {
          adminWsRef.current = null;
        }
        if (!disposed) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(connectAdminWs, 1800);
        }
      };
    };

    connectAdminWs();

    return () => {
      disposed = true;
      if (pingTimer) clearInterval(pingTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      closeDirectSession();
      try {
        adminWsRef.current?.close();
      } catch {
        // ignore
      }
      adminWsRef.current = null;
    };
  }, [token, admin, loadInitialData, authFetch, closeDirectSession]);

  const handleAuthenticated = (newToken: string, newAdmin: AdminUser) => {
    setNeedsSetup(false);
    setToken(newToken);
    setAdmin(newAdmin);
  };

  const handleLogout = () => {
    if (token) {
      void fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    closeDirectSession();
    activeSessionIdRef.current = null;
    adminWsRef.current?.close();
    setToken(null);
    setAdmin(null);
    setConsentPending(false);
    setActiveSessionMachineId(null);
    setLatestFrame(null);
  };

  const handleConnectMachine = (machine: MachineRecord, requireConsent?: boolean) => {
    if (!adminWsRef.current || adminWsRef.current.readyState !== WebSocket.OPEN) return;
    closeDirectSession();
    setSessionError(null);
    setConsentPending(false);
    setLatestFrame(null);
    setSessionRttMs(null);
    setRemoteClipboard(null);
    setFsListResult(null);
    setFsDownloadResult(null);
    setFsActionResult(null);
    setTerminalResults([]);
    setProcessListResult(null);
    activeSessionIdRef.current = machine.id;
    pendingBinaryFrameRef.current = null;
    activeSessionMonitorRef.current = 0;
    activeSessionQualityRef.current = 'balanced';
    setActiveSessionMachineId(machine.id);
    adminWsRef.current.send(
      JSON.stringify({
        type: 'admin:session_start',
        machineId: machine.id,
        monitorIndex: 0,
        quality: 'balanced',
        hideRemoteCursor: true,
        requireConsent:
          typeof requireConsent === 'boolean'
            ? requireConsent || machine.requireConsent
            : machine.requireConsent,
      })
    );
  };

  const handleConnectByAccessCode = async (
    rawCode: string,
    requireConsent?: boolean
  ): Promise<string | null> => {
    const trimmed = rawCode.trim();
    const digits = trimmed.replace(/\D+/g, '');
    if (!trimmed || (digits.length > 0 && digits.length !== 9 && !trimmed.startsWith('wks-'))) {
      return 'Digite os 9 dígitos do ID de acesso (ex.: 482 915 037).';
    }
    const queryKey = digits.length === 9 ? digits : trimmed;

    let target =
      machines.find((m) => m.accessCode === queryKey || m.id === queryKey) || null;

    if (!target || target.status === 'offline') {
      try {
        const res = await authFetch(`/api/machines/by-code/${encodeURIComponent(queryKey)}`);
        if (res.ok) {
          const data = (await res.json()) as { machine?: MachineRecord };
          if (data.machine) target = data.machine;
        }
      } catch {
        // fallback to cached list
      }
    }

    if (!target) {
      return 'Nenhuma estação encontrada com esse ID de acesso.';
    }
    if (target.status === 'offline') {
      const fmt =
        target.accessCode && target.accessCode.length === 9
          ? `${target.accessCode.slice(0, 3)} ${target.accessCode.slice(3, 6)} ${target.accessCode.slice(6, 9)}`
          : target.id;
      return `A estação ${target.hostname} (${fmt}) está offline no momento.`;
    }
    handleConnectMachine(target, requireConsent);
    return null;
  };

  const handleDisconnectSession = () => {
    closeDirectSession();
    if (activeSessionMachineId && adminWsRef.current?.readyState === WebSocket.OPEN) {
      adminWsRef.current.send(
        JSON.stringify({
          type: 'admin:session_end',
          machineId: activeSessionMachineId,
        })
      );
    }
    activeSessionIdRef.current = null;
    pendingBinaryFrameRef.current = null;
    setConsentPending(false);
    setActiveSessionMachineId(null);
    setLatestFrame(null);
    setSessionRttMs(null);
  };

  const sendSessionCommand = useCallback(
    (payload: Record<string, unknown>) => {
      if (!activeSessionMachineId || adminWsRef.current?.readyState !== WebSocket.OPEN) return;
      adminWsRef.current.send(
        JSON.stringify({
          ...payload,
          machineId: activeSessionMachineId,
          requestId: crypto.randomUUID(),
        })
      );
    },
    [activeSessionMachineId]
  );

  const handleSendInput = (event: RemoteInputEvent) => {
    const sock = getSessionTransport(activeSessionMachineId);
    if (!activeSessionMachineId || !sock) return;
    sock.send(
      JSON.stringify({
        type: 'admin:input',
        machineId: activeSessionMachineId,
        event,
      })
    );
  };

  const handleUpdateSessionConfig = (monitorIndex: number, quality: QualityPreset, hideRemoteCursor?: boolean) => {
    activeSessionMonitorRef.current = monitorIndex;
    activeSessionQualityRef.current = quality;
    const sock = getSessionTransport(activeSessionMachineId);
    if (!activeSessionMachineId || !sock) return;
    const payload = JSON.stringify({
      type: 'admin:session_config',
      machineId: activeSessionMachineId,
      monitorIndex,
      quality,
      ...(typeof hideRemoteCursor === 'boolean' ? { hideRemoteCursor } : {}),
    });
    sock.send(payload);
    if (adminWsRef.current && adminWsRef.current !== sock && adminWsRef.current.readyState === WebSocket.OPEN) {
      adminWsRef.current.send(payload);
    }
  };

  const handleRegisterFrameHandler = useCallback(
    (handler: ((pkt: BinaryFramePacket) => void) | null) => {
      frameHandlerRef.current = handler;
      if (handler && pendingBinaryFrameRef.current && pendingBinaryFrameRef.current.machineId === activeSessionIdRef.current) {
        const queued = pendingBinaryFrameRef.current;
        pendingBinaryFrameRef.current = null;
        handler(queued);
      }
    },
    []
  );

  const handleFrameAck = useCallback(
    (machineId: string, ts: number, congested?: boolean) => {
      const sock = getSessionTransport(machineId);
      if (sock) {
        sock.send(
          JSON.stringify({
            type: 'admin:frame_ack',
            machineId,
            ts,
            congested: Boolean(congested),
          })
        );
      }
    },
    [getSessionTransport]
  );

  const handleRequestKeyframe = useCallback(
    (machineId: string) => {
      const sock = getSessionTransport(machineId);
      if (sock) {
        sock.send(
          JSON.stringify({
            type: 'admin:request_keyframe',
            machineId,
          })
        );
      }
    },
    [getSessionTransport]
  );

  const handleBatchAction = (
    machineIds: string[],
    action: BatchActionType,
    message?: string
  ) => {
    if (adminWsRef.current?.readyState !== WebSocket.OPEN || machineIds.length === 0) return;
    adminWsRef.current.send(
      JSON.stringify({
        type: 'admin:batch_action',
        machineIds,
        action,
        message,
      })
    );
  };

  const handleUpdateMachine = async (
    id: string,
    updates: { alias?: string; groupName?: string; requireConsent?: boolean }
  ) => {
    const res = await authFetch(`/api/machines/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(updates),
    });
    if (res.ok) {
      setMachines((prev) =>
        prev.map((m) =>
          m.id === id
            ? {
                ...m,
                ...(updates.alias !== undefined ? { alias: updates.alias } : {}),
                ...(updates.groupName !== undefined ? { groupName: updates.groupName } : {}),
                ...(updates.requireConsent !== undefined
                  ? { requireConsent: updates.requireConsent }
                  : {}),
              }
            : m
        )
      );
    }
  };

  const handleDeleteMachine = async (id: string) => {
    await authFetch(`/api/machines/${id}`, { method: 'DELETE' });
  };

  const handleCreateAdmin = async (payload: {
    name: string;
    email: string;
    password: string;
  }): Promise<string | null> => {
    const res = await authFetch('/api/admins', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as { admin?: AdminUser; error?: string };
    if (!res.ok || !data.admin) return data.error || 'Erro ao cadastrar administrador.';
    setAdminsList((prev) => [...prev, data.admin!]);
    return null;
  };

  const handleToggleAdminStatus = async (id: string, active: boolean) => {
    const res = await authFetch(`/api/admins/${id}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ active }),
    });
    if (res.ok) {
      const data = (await res.json()) as { admin: AdminUser };
      setAdminsList((prev) => prev.map((a) => (a.id === id ? data.admin : a)));
    }
  };

  const handleCreateGroup = async (name: string, description: string): Promise<string | null> => {
    const res = await authFetch('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name, description }),
    });
    const data = (await res.json()) as { group?: GroupRecord; error?: string };
    if (!res.ok || !data.group) return data.error || 'Erro ao criar setor.';
    setGroups((prev) => [...prev, data.group!]);
    return null;
  };

  const handleScanNetwork = async (cidr?: string) => {
    setNetworkError(null);
    setNetworkScanning(true);
    try {
      const res = await authFetch('/api/network/scan', {
        method: 'POST',
        body: JSON.stringify({ cidr }),
      });
      const data = (await res.json()) as {
        subnets?: NetworkSubnetInfo[];
        devices?: NetworkDeviceRecord[];
        error?: string;
      };
      if (!res.ok) {
        setNetworkError(data.error || 'Erro ao varrer rede corporativa.');
        return;
      }
      if (data.subnets) setNetworkSubnets(data.subnets);
      if (data.devices) setNetworkDevices(data.devices);
    } catch {
      setNetworkError('Falha de comunicação ao varrer a rede.');
    } finally {
      setNetworkScanning(false);
    }
  };

  const triggerAuthDownload = async (endpoint: string, filename: string) => {
    const res = await authFetch(endpoint);
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadInstaller = async (groupName: string) => {
    if (isWindowsServer) {
      await triggerAuthDownload(
        `/api/download/station-exe?group=${encodeURIComponent(groupName)}`,
        'vDesk-Estacao.exe'
      );
      return;
    }
    await triggerAuthDownload(
      `/api/download/station-installer?group=${encodeURIComponent(groupName)}`,
      'vDesk-Estacao.bat'
    );
  };

  const handleDownloadServerInstaller = async () => {
    if (isWindowsServer) {
      await triggerAuthDownload(
        '/api/download/server-exe',
        'vDesk-Servidor.exe'
      );
      return;
    }
    await triggerAuthDownload(
      '/api/download/server-installer',
      'vDesk-Configurar-Servidor.bat'
    );
  };

  const handleDownloadExeBuilder = async (groupName: string) => {
    await triggerAuthDownload(
      `/api/download/exe-builder?group=${encodeURIComponent(groupName)}`,
      'vDesk-Gerar-Executaveis.bat'
    );
  };

  const handleDownloadPanelExe = async () => {
    await triggerAuthDownload(
      '/api/download/panel-installer-exe',
      'Instalar-vDesk-App.exe'
    );
  };

  const handleDownloadFullInstaller = async (groupName: string) => {
    await triggerAuthDownload(
      `/api/download/full-installer?group=${encodeURIComponent(groupName)}`,
      'vDesk-Instalador-Completo.bat'
    );
  };

  const handleDownloadUninstaller = async () => {
    await triggerAuthDownload(
      '/api/download/uninstaller',
      'vDesk-Desinstalador-Total.bat'
    );
  };

  if (checkingAuth && !splashMode) {
    return (
      <div className="min-h-screen bg-[#0B0D11] flex items-center justify-center text-sm text-[#9CA3AF]">
        Carregando vDesk Acesso Remoto...
      </div>
    );
  }

  if (!token || !admin) {
    return (
      <>
        {!checkingAuth && (
          <AuthGate
            needsSetup={needsSetup}
            setupRequiresPasscode={setupRequiresPasscode}
            onAuthenticated={handleAuthenticated}
            onReplaySplash={() => setSplashMode('loop')}
          />
        )}
        {splashMode && (
          <SplashScreen
            mode={splashMode}
            readyToExit={!checkingAuth}
            onComplete={() => setSplashMode(null)}
          />
        )}
      </>
    );
  }

  const onlineCount = machines.filter((m) => m.status !== 'offline').length;
  const activeSessionMachine = activeSessionMachineId
    ? machines.find((m) => m.id === activeSessionMachineId) || null
    : null;

  return (
    <div className="min-h-screen flex bg-[#0B0D11] text-[#F3F4F6]">
      <Sidebar
        activeSection={activeSection}
        onSelectSection={setActiveSection}
        admin={admin}
        onlineCount={onlineCount}
        totalCount={machines.length}
        onLogout={handleLogout}
        onReplaySplash={() => setSplashMode('loop')}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="bg-[#0F1117] border-b border-[#222733] px-8 py-5 flex items-center justify-between gap-8">
          <div className="min-w-0">
            <h1 className="text-xl font-bold tracking-tight text-[#F3F4F6] truncate">
              {SECTION_META[activeSection].title}
            </h1>
            <p className="text-xs text-[#9CA3AF] mt-0.5 truncate">
              {SECTION_META[activeSection].subtitle}
            </p>
          </div>
          <div className="flex items-center gap-4 shrink-0">
            <span className="text-xs text-[#9CA3AF] font-mono tabular-nums whitespace-nowrap">
              {onlineCount} ativas · {machines.length} conectadas
            </span>
          </div>
        </header>

        {sessionError && (
          <div className="mx-8 mt-5 px-4 py-3 text-xs font-medium text-[#FCA5A5] bg-[#2A1215] border border-[#7F1D1D] rounded-lg">
            {sessionError}
          </div>
        )}

        <main className="flex-1 p-8 max-w-[1440px] w-full">
          {(activeSection === 'grid' || activeSection === 'inventory') && (
            <WorkstationGrid
              mode={activeSection}
              machines={machines}
              groups={groups}
              latestAgentVersion={latestAgentVersion}
              updateWindow={updateWindow}
              onTriggerAgentUpdate={async (params) => {
                await authFetch('/api/agent/update-trigger', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(params),
                });
              }}
              onSaveUpdateWindow={async (cfg) => {
                const res = await authFetch('/api/agent/update-window', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(cfg),
                });
                if (res.ok) {
                  const data = (await res.json()) as { window: AgentUpdateWindowConfig };
                  setUpdateWindow(data.window);
                }
              }}
              failoverConfig={failoverConfig}
              onSaveFailoverConfig={async (cfg) => {
                const res = await authFetch('/api/settings/failover', {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(cfg),
                });
                const data = (await res.json()) as { failover?: FailoverConfig; error?: string };
                if (!res.ok) return data.error || 'Erro ao salvar failover.';
                if (data.failover) setFailoverConfig(data.failover);
                return null;
              }}
              alerts={alerts}
              alertRules={alertRules}
              onSaveAlertRules={async (rules) => {
                const res = await authFetch('/api/settings/alerts', {
                  method: 'PUT',
                  body: JSON.stringify(rules),
                });
                if (res.ok) {
                  const data = (await res.json()) as { rules: AlertRuleConfig };
                  setAlertRules(data.rules);
                }
              }}
              onWakeMachine={async (machineId) => {
                const res = await authFetch(`/api/machines/${machineId}/wol`, { method: 'POST' });
                const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
                return { ok: Boolean(data.ok), message: data.message || data.error || 'Sem resposta.' };
              }}
              onConnectMachine={handleConnectMachine}
              onConnectByAccessCode={handleConnectByAccessCode}
              onBatchAction={handleBatchAction}
              onUpdateMachine={handleUpdateMachine}
              onDeleteMachine={handleDeleteMachine}
              onNavigateToDeployment={() => setActiveSection('download')}
            />
          )}

          {activeSection === 'network' && (
            <NetworkDiscoveryView
              subnets={networkSubnets}
              devices={networkDevices}
              machines={machines}
              scanning={networkScanning}
              scanError={networkError}
              onScanNetwork={handleScanNetwork}
              onConnectMachine={handleConnectMachine}
              onNavigateToDeployment={() => setActiveSection('download')}
            />
          )}

          {activeSection === 'playbooks' && (
            <PlaybooksView
              machines={machines}
              groups={groups}
              authFetch={authFetch}
            />
          )}

          {activeSection === 'team' && (
            <TeamManagementView
              admins={adminsList}
              currentAdminId={admin.id}
              onCreateAdmin={handleCreateAdmin}
              onToggleAdminStatus={handleToggleAdminStatus}
              authFetch={authFetch}
              onRefreshAdmins={loadInitialData}
            />
          )}

          {activeSection === 'audit' && token && (
            <AuditLogView authFetch={authFetch} token={token} />
          )}

          <div className={activeSection === 'download' ? 'space-y-6' : 'hidden'}>
            <DownloadStationView
              groups={groups}
              isWindowsServer={isWindowsServer}
              onDownloadFullInstaller={handleDownloadFullInstaller}
              onDownloadInstaller={handleDownloadInstaller}
              onDownloadPanelExe={handleDownloadPanelExe}
              onDownloadServerInstaller={handleDownloadServerInstaller}
              onDownloadExeBuilder={handleDownloadExeBuilder}
              onDownloadUninstaller={handleDownloadUninstaller}
              onCreateGroup={handleCreateGroup}
            />
            <TestEndpointAgent
              groups={groups.map((g) => g.name)}
              enrollmentKeyRequired={enrollmentKeyRequired}
            />
          </div>
        </main>
      </div>

      {activeSessionMachine && (
        <RemoteSessionView
          machine={activeSessionMachine}
          consentPending={consentPending}
          latestFrame={latestFrame}
          sessionRttMs={sessionRttMs}
          sessionStreamStats={sessionStreamStats}
          onRegisterFrameHandler={handleRegisterFrameHandler}
          onFrameAck={handleFrameAck}
          onRequestKeyframe={handleRequestKeyframe}
          remoteClipboard={remoteClipboard}
          fsListResult={fsListResult}
          fsDownloadResult={fsDownloadResult}
          fsActionResult={fsActionResult}
          terminalResults={terminalResults}
          processListResult={processListResult}
          onSendInput={handleSendInput}
          onUpdateConfig={handleUpdateSessionConfig}
          onToggleLock={(shouldLock) =>
            handleBatchAction([activeSessionMachine.id], shouldLock ? 'lock' : 'unlock')
          }
          onPowerAction={(action) => handleBatchAction([activeSessionMachine.id], action)}
          onRequestFsList={(dirPath) =>
            sendSessionCommand({ type: 'admin:fs_list', path: dirPath })
          }
          onRequestFsDownload={(filePath) =>
            sendSessionCommand({ type: 'admin:fs_download', path: filePath })
          }
          onRequestFsUpload={(dirPath, fileName, dataBase64) =>
            sendSessionCommand({ type: 'admin:fs_upload', dirPath, fileName, dataBase64 })
          }
          onRequestFsDelete={(targetPath) =>
            sendSessionCommand({ type: 'admin:fs_delete', path: targetPath })
          }
          onRequestFsMkdir={(dirPath) =>
            sendSessionCommand({ type: 'admin:fs_mkdir', path: dirPath })
          }
          onRequestFsOpen={(targetPath) =>
            sendSessionCommand({ type: 'admin:fs_open', path: targetPath })
          }
          onExecCommand={(command, cwd) =>
            sendSessionCommand({ type: 'admin:exec', command, cwd })
          }
          onRequestProcesses={() => sendSessionCommand({ type: 'admin:processes_list' })}
          onKillProcess={(pid) => sendSessionCommand({ type: 'admin:process_kill', pid })}
          onDisconnect={handleDisconnectSession}
        />
      )}
      {splashMode && (
        <SplashScreen
          mode={splashMode}
          readyToExit={!checkingAuth}
          onComplete={() => setSplashMode(null)}
        />
      )}
    </div>
  );
}
