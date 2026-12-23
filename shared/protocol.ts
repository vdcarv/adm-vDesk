export type UserRole = 'admin';

export type MachineStatus = 'online' | 'offline' | 'in_session';

export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  primary: boolean;
}

export type CaptureEngine = 'dxgi' | 'gdi' | 'ps1' | 'native';

export interface SessionStreamStats {
  machineId: string;
  captureEngine: CaptureEngine;
  avgCapMs: number;
  maxCapMs: number;
  rawCapMs?: number;
  fps: number;
  rttMs: number;
  quality: QualityPreset;
  direct: boolean;
  fallbackReason?: string | null;
  cursorHidden?: boolean;
}

export type AgentUpdateStatus = 'idle' | 'pending' | 'downloading' | 'applying' | 'ok' | 'rollback' | 'failed';

export interface AgentUpdateWindowConfig {
  enabled: boolean;
  startHour: number; // 0-23 local server hour
  endHour: number;   // 0-23 local server hour
}

export type ServerRole = 'primary' | 'backup';

export interface FailoverConfig {
  backupServerUrls: string[];
  failoverDelayMs: number;
  primaryDwellMs: number;
}

export interface MachineRecord {
  id: string;
  accessCode: string;
  hostname: string;
  alias: string;
  groupName: string;
  os: string;
  arch: string;
  ipAddress: string;
  windowsUser: string;
  agentVersion: string;
  monitors: MonitorInfo[];
  status: MachineStatus;
  locked: boolean;
  requireConsent: boolean;
  lastSeenAt: string;
  createdAt: string;
  activeAdminName?: string | null;
  thumbnailDataUrl?: string | null;
  thumbnailUpdatedAt?: string | null;
  captureEngine?: CaptureEngine;
  captureMs?: number | null;
  captureFallbackReason?: string | null;
  updateStatus?: AgentUpdateStatus;
  updateTargetVersion?: string | null;
  updateMessage?: string | null;
  updateUpdatedAt?: string | null;
  serverRole?: ServerRole;
  connectedServerUrl?: string | null;
  macAddress?: string | null;
  freeDiskGb?: number | null;
  totalDiskGb?: number | null;
  diskUsedPct?: number | null;
  uptimeSec?: number | null;
}

export interface AlertRuleConfig {
  offlineMinutes: number;
  businessHourStart: number;
  businessHourEnd: number;
  diskPctThreshold: number;
  alertOutdated: boolean;
  alertUpdateFail: boolean;
  alertOnBackup: boolean;
}

export interface AlertRecord {
  id: string;
  machineId: string;
  machineHostname: string;
  kind: 'offline' | 'disk_low' | 'outdated' | 'update_failed' | 'on_backup';
  severity: 'warn' | 'critical';
  message: string;
  resolved: boolean;
  createdAt: string;
  resolvedAt: string | null;
}

export interface PlaybookParamDef {
  key: string;
  label: string;
  type: 'text' | 'number';
  placeholder?: string;
  defaultValue?: string;
  required?: boolean;
}

export interface PlaybookDefinition {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  requiresElevation: boolean;
  disruptive: boolean;
  destructive: boolean;
  timeoutSec: number;
  params: PlaybookParamDef[];
  script: string;
  createdAt: string;
}

export type PlaybookResultStatus = 'pending' | 'running' | 'ok' | 'error' | 'timeout' | 'cancelled' | 'offline';

export interface PlaybookRunResult {
  machineId: string;
  machineHostname: string;
  status: PlaybookResultStatus;
  outputSummary: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface PlaybookRunRecord {
  id: string;
  playbookId: string;
  playbookName: string;
  adminEmail: string;
  adminName: string;
  status: 'scheduled' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  cancelled: boolean;
  scheduledFor: string | null;
  createdAt: string;
  finishedAt: string | null;
  results: PlaybookRunResult[];
}

export interface GroupRecord {
  id: string;
  name: string;
  description: string;
  createdAt: string;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  active: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  totpEnabled?: boolean;
}

export interface AuditLogFilter {
  from?: string;
  to?: string;
  adminId?: string;
  machineId?: string;
  action?: string;
  limit?: number;
}

export interface EnrollmentKeyRecord {
  id: string;
  label: string;
  keyPrefix: string;
  groupName: string;
  createdBy: string;
  active: boolean;
  usageCount: number;
  createdAt: string;
}

export interface AuditLogRecord {
  id: string;
  adminId: string;
  adminEmail: string;
  adminName: string;
  action: string;
  machineId: string | null;
  machineHostname: string | null;
  details: string;
  ipAddress: string;
  createdAt: string;
}

export type QualityPreset = 'low' | 'balanced' | 'high';

export type SpecialKeyCombo =
  | 'ctrl_alt_del'
  | 'win_l'
  | 'switch_user'
  | 'alt_tab'
  | 'alt_f4'
  | 'win_key'
  | 'win_r'
  | 'win_d'
  | 'win_e'
  | 'task_mgr'
  | 'print_screen';

export type QuickAppTarget =
  | 'browser'
  | 'explorer'
  | 'terminal'
  | 'taskmgr'
  | 'settings';

export type RemoteInputEvent =
  | { type: 'mousemove'; x: number; y: number; monitorIndex: number }
  | { type: 'mousedown'; x: number; y: number; button: 'left' | 'middle' | 'right'; monitorIndex: number }
  | { type: 'mouseup'; x: number; y: number; button: 'left' | 'middle' | 'right'; monitorIndex: number }
  | { type: 'wheel'; deltaY: number; x: number; y: number; monitorIndex: number }
  | { type: 'keydown'; key: string; code: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }
  | { type: 'keyup'; key: string; code: string; ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }
  | { type: 'special_key'; combo: SpecialKeyCombo }
  | { type: 'clipboard_set'; text: string }
  | { type: 'clipboard_get' }
  | { type: 'launch_app'; app: QuickAppTarget | 'custom'; command?: string };

export type BatchActionType =
  | 'lock'
  | 'unlock'
  | 'broadcast_message'
  | 'request_thumbnails'
  | 'restart_agent'
  | 'reboot_os'
  | 'shutdown_os';

export interface FramePayload {
  machineId: string;
  monitorIndex: number;
  width: number;
  height: number;
  dataUrl: string;
  timestamp: number;
  fps?: number;
}

export interface RemoteFileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  modifiedAt: string;
}

export interface RemoteFsListResult {
  requestId: string;
  machineId: string;
  currentPath: string;
  parentPath: string | null;
  drives: string[];
  entries: RemoteFileEntry[];
  error?: string;
}

export interface RemoteFileDownloadResult {
  requestId: string;
  machineId: string;
  filePath: string;
  fileName: string;
  dataBase64: string;
  size: number;
  error?: string;
}

export interface RemoteFsActionResult {
  requestId: string;
  machineId: string;
  action: 'upload' | 'delete' | 'mkdir' | 'open';
  path: string;
  ok: boolean;
  error?: string;
}

export interface RemoteTerminalResult {
  requestId: string;
  machineId: string;
  command: string;
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RemoteProcessEntry {
  pid: number;
  name: string;
  title: string;
  memoryMb: number;
}

export interface RemoteProcessListResult {
  requestId: string;
  machineId: string;
  processes: RemoteProcessEntry[];
  error?: string;
}

export interface NetworkSubnetInfo {
  interfaceName: string;
  localIp: string;
  netmask: string;
  cidr: string;
}

export type AgentCoverageStatus = 'agent_online' | 'agent_in_session' | 'agent_offline' | 'no_agent';

export interface NetworkDeviceRecord {
  ipAddress: string;
  macAddress: string;
  hostname: string;
  subnet: string;
  openPorts: number[];
  discoverySource: string;
  reachability: 'online' | 'arp_cached';
  agentStatus: AgentCoverageStatus;
  machineId: string | null;
  accessCode: string | null;
  windowsUser: string | null;
  lastDiscoveredAt: string;
}
