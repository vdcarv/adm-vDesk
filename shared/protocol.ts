export type UserRole = 'admin';

export type MachineStatus = 'online' | 'offline' | 'in_session';

export interface MonitorInfo {
  index: number;
  name: string;
  width: number;
  height: number;
  primary: boolean;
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
