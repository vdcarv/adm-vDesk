import { type ChildProcess, exec, execFile, execFileSync, spawn } from 'child_process';
import crypto from 'crypto';
import dgram from 'dgram';
import fs from 'fs';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  BatchActionType,
  MonitorInfo,
  QualityPreset,
  RemoteFileEntry,
  RemoteInputEvent,
  RemoteProcessEntry,
} from '../shared/protocol.ts';

interface AgentConfig {
  serverUrl?: string;
  backupServerUrls?: string[];
  failoverDelayMs?: number;
  primaryDwellMs?: number;
  enrollmentKey?: string;
  machineId?: string;
  groupName?: string;
  thumbnailIntervalMs?: number;
}

const AGENT_VERSION = '2.5.1';
const AGENT_PROTOCOL_VERSION = 2;
const BEACON_PORT = 41234;
const DIRECT_LAN_PORT = 19876;
const DISCOVER_MAGIC = 'VDESK_DISCOVER';
const MAX_TRANSFER_BYTES = 20 * 1024 * 1024;


function resolveAgentBaseDir(): string {
  const candidates: string[] = [];
  try {
    if (typeof __dirname === 'string' && __dirname) {
      candidates.push(__dirname);
    }
  } catch {
    // ignore in ESM
  }
  if (process.argv[1]) {
    candidates.push(path.dirname(path.resolve(process.argv[1])));
  }
  if (process.env.ProgramData) {
    candidates.push(path.join(process.env.ProgramData, 'vDesk', 'Estacao'));
  }
  candidates.push(process.cwd(), path.resolve(process.cwd(), 'agent'));

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, 'vdesk.agent.config.json')) ||
      fs.existsSync(path.join(dir, 'windows', 'screen-capture.ps1'))
    ) {
      return dir;
    }
  }
  return candidates[0] || process.cwd();
}

const BASE_DIR = resolveAgentBaseDir();
const CONFIG_PATH = path.resolve(BASE_DIR, 'vdesk.agent.config.json');
const MACHINE_ID_FILE = path.resolve(BASE_DIR, 'data', '.agent-machine-id');
const ACCESS_CODE_FILE = path.resolve(BASE_DIR, 'data', '.agent-access-code');
const ACCESS_CODE_TXT = path.resolve(BASE_DIR, 'SEU-ID-VDESK.txt');
const AGENT_LOG_FILE = path.resolve(BASE_DIR, 'data', 'agent.log');

function logAgent(level: 'INFO' | 'WARN' | 'ERROR', msg: string): void {
  try {
    fs.mkdirSync(path.dirname(AGENT_LOG_FILE), { recursive: true });
    try {
      const st = fs.statSync(AGENT_LOG_FILE);
      if (st.size > 512 * 1024) {
        const tail = fs.readFileSync(AGENT_LOG_FILE, 'utf8').slice(-128 * 1024);
        fs.writeFileSync(AGENT_LOG_FILE, tail, 'utf8');
      }
    } catch {
      // ignore stat/truncate race
    }
    const line = `[${new Date().toISOString()}] [${level}] ${msg}\n`;
    fs.appendFileSync(AGENT_LOG_FILE, line, 'utf8');
  } catch {
    // ignore log write errors
  }
}

process.on('uncaughtException', (err) => {
  logAgent('ERROR', `uncaughtException: ${err && err.stack ? err.stack : String(err)}`);
});

process.on('unhandledRejection', (reason) => {
  logAgent('ERROR', `unhandledRejection: ${reason instanceof Error && reason.stack ? reason.stack : String(reason)}`);
});

function resolveWindowsScript(name: string): string {
  const direct = path.resolve(BASE_DIR, 'windows', name);
  if (fs.existsSync(direct)) return direct;
  return path.resolve(process.cwd(), 'agent', 'windows', name);
}

function loadConfig(): AgentConfig {
  let fileCfg: Partial<AgentConfig> = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as Partial<AgentConfig>;
    } catch {
      fileCfg = {};
    }
  }
  const envBackups = process.env.VDESK_BACKUP_SERVER_URLS
    ? process.env.VDESK_BACKUP_SERVER_URLS.split(/[,\n]+/).map((s) => s.trim()).filter(Boolean)
    : undefined;
  return {
    serverUrl: process.env.VDESK_SERVER_URL || fileCfg.serverUrl,
    backupServerUrls: envBackups ?? (Array.isArray(fileCfg.backupServerUrls) ? fileCfg.backupServerUrls : []),
    failoverDelayMs: fileCfg.failoverDelayMs,
    primaryDwellMs: fileCfg.primaryDwellMs,
    enrollmentKey: process.env.VDESK_ENROLLMENT_KEY || fileCfg.enrollmentKey || '',
    machineId: process.env.VDESK_MACHINE_ID || fileCfg.machineId,
    groupName: process.env.VDESK_GROUP || fileCfg.groupName || 'Matriz — Administrativo',
    thumbnailIntervalMs: fileCfg.thumbnailIntervalMs || 10000,
  };
}

async function discoverServerViaLan(): Promise<string> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;

    const finish = (url: string) => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // ignore
      }
      resolve(url);
    };

    const timeout = setTimeout(() => {
      finish('ws://127.0.0.1:3000/ws/agent');
    }, 1500);

    socket.on('message', (msg) => {
      try {
        const parsed = JSON.parse(msg.toString('utf8')) as { service?: string; wsUrl?: string };
        if (parsed.service === 'vdesk-agent' && parsed.wsUrl) {
          clearTimeout(timeout);
          finish(parsed.wsUrl);
        }
      } catch {
        // ignore
      }
    });

    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        const buf = Buffer.from(DISCOVER_MAGIC, 'utf8');
        socket.send(buf, 0, buf.length, BEACON_PORT, '255.255.255.255');
      } catch {
        clearTimeout(timeout);
        finish('ws://127.0.0.1:3000/ws/agent');
      }
    });
  });
}

function getPersistentMachineId(configuredId?: string): string {
  if (configuredId) return configuredId;
  try {
    if (fs.existsSync(MACHINE_ID_FILE)) {
      const saved = fs.readFileSync(MACHINE_ID_FILE, 'utf8').trim();
      if (saved) return saved;
    }
    fs.mkdirSync(path.dirname(MACHINE_ID_FILE), { recursive: true });
    const generated = `wks-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '')}-${crypto
      .randomBytes(3)
      .toString('hex')}`;
    fs.writeFileSync(MACHINE_ID_FILE, generated, 'utf8');
    return generated;
  } catch {
    return `wks-${os.hostname().toLowerCase()}`;
  }
}

function formatAccessCode(code: string): string {
  const digits = String(code || '').replace(/\D+/g, '');
  if (digits.length === 9) {
    return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
  }
  return digits;
}

function loadSavedAccessCode(): string {
  try {
    if (fs.existsSync(ACCESS_CODE_FILE)) {
      const digits = fs.readFileSync(ACCESS_CODE_FILE, 'utf8').replace(/\D+/g, '');
      if (digits.length === 9) return digits;
    }
  } catch {
    // ignore
  }
  return '';
}

function saveAccessCode(code: string): string {
  const digits = String(code || '').replace(/\D+/g, '');
  if (digits.length !== 9) return '';
  try {
    fs.mkdirSync(path.dirname(ACCESS_CODE_FILE), { recursive: true });
    fs.writeFileSync(ACCESS_CODE_FILE, digits, 'utf8');
    fs.writeFileSync(
      ACCESS_CODE_TXT,
      `vDesk Acesso Remoto\r\nComputador: ${os.hostname()}\r\nSeu ID de Acesso: ${formatAccessCode(digits)}\r\n`,
      'utf8'
    );
  } catch {
    // ignore
  }
  return digits;
}

function isPrivateRfc1918Ip(ip: string): boolean {
  if (ip.startsWith('192.168.') || ip.startsWith('10.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1] || 0);
    return second >= 16 && second <= 31;
  }
  return false;
}

function getLocalIps(): string[] {
  const nets = os.networkInterfaces();
  const candidates: Array<{ ip: string; score: number }> = [];
  const seen = new Set<string>();

  for (const name of Object.keys(nets)) {
    const virtualPenalty = /vethernet|wsl|hyper-v|virtualbox|vbox|vmware|loopback|isatap|teredo|npcap|docker|tailscale|zerotier/i.test(name) ? -40 : 0;
    for (const netInfo of nets[name] || []) {
      if (netInfo.family !== 'IPv4' || netInfo.internal) continue;
      const ip = netInfo.address;
      if (!ip || ip === '0.0.0.0' || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      if (seen.has(ip)) continue;
      seen.add(ip);
      const rfcBonus = isPrivateRfc1918Ip(ip) ? 100 : 20;
      const wifiEthBonus = /ethernet|wi-fi|wifi|wlan|lan/i.test(name) ? 15 : 0;
      const virtualSubnetPenalty = ip.startsWith('192.168.56.') || ip.startsWith('192.168.99.') || ip.startsWith('172.17.') ? -60 : 0;
      candidates.push({ ip, score: rfcBonus + wifiEthBonus + virtualPenalty + virtualSubnetPenalty });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.map((c) => c.ip);
}

function getLocalIp(): string {
  const ips = getLocalIps();
  return ips[0] || '127.0.0.1';
}

function getPrimaryMacAddress(): string | null {
  const primaryIp = getLocalIp();
  const nets = os.networkInterfaces();
  let fallback: string | null = null;
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const iface of entries) {
      if (iface.internal || !iface.mac || iface.mac === '00:00:00:00:00:00') continue;
      if (iface.address === primaryIp) return iface.mac.toUpperCase();
      if (!fallback && iface.family === 'IPv4') fallback = iface.mac.toUpperCase();
    }
  }
  return fallback;
}

let cachedDiskStats: { ts: number; freeDiskGb: number; totalDiskGb: number; diskUsedPct: number } | null = null;
function getCachedDiskStats(): { freeDiskGb: number; totalDiskGb: number; diskUsedPct: number } | null {
  if (cachedDiskStats && Date.now() - cachedDiskStats.ts < 5 * 60_000) {
    return {
      freeDiskGb: cachedDiskStats.freeDiskGb,
      totalDiskGb: cachedDiskStats.totalDiskGb,
      diskUsedPct: cachedDiskStats.diskUsedPct,
    };
  }
  try {
    const statFsFn = (fs as unknown as { statfsSync?: (p: string) => { bsize: number; blocks: number; bavail: number } }).statfsSync;
    if (typeof statFsFn !== 'function') return null;
    const driveRoot = process.platform === 'win32' ? (process.env.SystemDrive || 'C:') + '\\' : '/';
    const s = statFsFn(driveRoot);
    if (!s || !s.blocks || !s.bsize) return null;
    const totalBytes = s.blocks * s.bsize;
    const freeBytes = s.bavail * s.bsize;
    const usedPct = Math.max(0, Math.min(100, ((totalBytes - freeBytes) / totalBytes) * 100));
    cachedDiskStats = {
      ts: Date.now(),
      freeDiskGb: Number((freeBytes / 1024 ** 3).toFixed(2)),
      totalDiskGb: Number((totalBytes / 1024 ** 3).toFixed(2)),
      diskUsedPct: Number(usedPct.toFixed(1)),
    };
    return {
      freeDiskGb: cachedDiskStats.freeDiskGb,
      totalDiskGb: cachedDiskStats.totalDiskGb,
      diskUsedPct: cachedDiskStats.diskUsedPct,
    };
  } catch {
    return null;
  }
}

function sendWolMagicPacketLocal(mac: string, targetBroadcast?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const hex = String(mac || '').replace(/[^a-fA-F0-9]/g, '');
    if (hex.length !== 12) {
      resolve(false);
      return;
    }
    const macBytes = Buffer.from(hex, 'hex');
    const pkt = Buffer.alloc(6 + 16 * 6);
    pkt.fill(0xff, 0, 6);
    for (let i = 0; i < 16; i++) macBytes.copy(pkt, 6 + i * 6);
    const sock = dgram.createSocket('udp4');
    sock.on('error', () => {
      try { sock.close(); } catch { /* ignore */ }
      resolve(false);
    });
    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
        const dest = targetBroadcast || '255.255.255.255';
        sock.send(pkt, 9, dest, (err) => {
          try { sock.close(); } catch { /* ignore */ }
          resolve(!err);
        });
      } catch {
        try { sock.close(); } catch { /* ignore */ }
        resolve(false);
      }
    });
  });
}

function ensureDirectFirewallRule(port: number): void {
  if (process.platform !== 'win32' || port <= 0) return;
  const psCmd =
    `Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { $_.Program -like '*\\node.exe' } | Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue; ` +
    `netsh advfirewall firewall delete rule name="vDesk LAN Direct" | Out-Null; ` +
    `netsh advfirewall firewall add rule name="vDesk LAN Direct" dir=in action=allow protocol=TCP localport=${port} profile=any | Out-Null`;
  execFile(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', psCmd],
    { windowsHide: true, timeout: 6000 },
    () => {}
  );
}

const MONITOR_PS_SCRIPT = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class VDeskDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }' -ErrorAction SilentlyContinue; try { [VDeskDpi]::SetProcessDPIAware() | Out-Null } catch {}; Add-Type -AssemblyName System.Windows.Forms; @([System.Windows.Forms.Screen]::AllScreens | Sort-Object @{Expression={if ($_.Primary) {0} else {1}}}, @{Expression={$_.Bounds.X}}, @{Expression={$_.Bounds.Y}}, DeviceName) | ForEach-Object -Begin {$i=0} -Process { [PSCustomObject]@{ index=$i; name=$_.DeviceName; width=$_.Bounds.Width; height=$_.Bounds.Height; primary=$_.Primary }; $i++ } | ConvertTo-Json -Compress`;

function parseMonitorsOutput(out: string): MonitorInfo[] | null {
  const trimmed = out.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.map((m, idx) => ({
      index: idx,
      name: String(m.name || `Monitor ${idx + 1}`).replace('\\\\.\\', ''),
      width: Number(m.width || 1920),
      height: Number(m.height || 1080),
      primary: Boolean(m.primary),
    }));
  } catch {
    return null;
  }
}

function getCaptureExePath(): string | null {
  if (process.platform !== 'win32') return null;
  return ensureCompiledHelper(
    'vdesk-capture.exe',
    'vdesk-capture.cs',
    NATIVE_CAPTURE_CS,
    ['System.dll', 'System.Drawing.dll'],
    ['/unsafe']
  );
}

function getActiveWindowsUserAsync(): Promise<string> {
  return Promise.resolve(os.userInfo().username);
}

function detectMonitors(): MonitorInfo[] {
  if (process.platform === 'win32') {
    try {
      const capExe = getCaptureExePath();
      if (capExe) {
        const out = execFileSync(capExe, ['--monitors'], { timeout: 5000, encoding: 'utf8', windowsHide: true });
        const parsed = parseMonitorsOutput(out);
        if (parsed && parsed.length > 0) return parsed;
      }
    } catch {
      // Fallback below
    }
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', MONITOR_PS_SCRIPT], {
        timeout: 4000,
        encoding: 'utf8',
        windowsHide: true,
      });
      const parsed = parseMonitorsOutput(out);
      if (parsed && parsed.length > 0) return parsed;
    } catch {
      // Fallback below
    }
  }
  return [{ index: 0, name: 'DISPLAY1', width: 1920, height: 1080, primary: true }];
}

function detectMonitorsAsync(): Promise<MonitorInfo[] | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    const capExe = getCaptureExePath();
    if (capExe) {
      execFile(capExe, ['--monitors'], { timeout: 4000, encoding: 'utf8', windowsHide: true }, (err, stdout) => {
        if (!err && stdout) {
          const parsed = parseMonitorsOutput(stdout);
          if (parsed && parsed.length > 0) {
            resolve(parsed);
            return;
          }
        }
        resolve(null);
      });
      return;
    }
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', MONITOR_PS_SCRIPT],
      { timeout: 4000, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null);
          return;
        }
        resolve(parseMonitorsOutput(stdout));
      }
    );
  });
}

const NATIVE_CAPTURE_CS = `
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class CaptureHelper
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetDesktopWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindowDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint iUsage, out IntPtr ppvBits, IntPtr hSection, uint dwOffset);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool BitBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight, IntPtr hdcSrc, int nXSrc, int nYSrc, int dwRop);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern bool StretchBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight, IntPtr hdcSrc, int nXSrc, int nYSrc, int nSrcWidth, int nSrcHeight, int dwRop);

    [DllImport("gdi32.dll")]
    private static extern int SetStretchBltMode(IntPtr hdc, int mode);

    [DllImport("gdi32.dll")]
    private static extern bool GdiFlush();

    [DllImport("user32.dll")]
    private static extern bool GetCursorInfo(ref CURSORINFO pci);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern IntPtr LoadCursor(IntPtr hInstance, IntPtr lpCursorName);

    [DllImport("user32.dll")]
    private static extern IntPtr CopyIcon(IntPtr hIcon);

    [DllImport("user32.dll")]
    private static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);

    [DllImport("user32.dll")]
    private static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyHeight, int istepIfAniCur, IntPtr hbrFlickerFreeDraw, int diFlags);

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);

    [DllImport("d3d11.dll")]
    private static extern int D3D11CreateDevice(
        IntPtr pAdapter,
        int driverType,
        IntPtr software,
        uint flags,
        int[] pFeatureLevels,
        uint featureLevels,
        uint sdkVersion,
        out IntPtr ppDevice,
        out int pFeatureLevel,
        out IntPtr ppImmediateContext
    );

    [DllImport("dxgi.dll")]
    private static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr ppFactory);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int EnumAdapters1Fn(IntPtr self, uint adapterIndex, out IntPtr ppAdapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int EnumOutputsFn(IntPtr self, uint outputIndex, out IntPtr ppOutput);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int OutputGetDescFn(IntPtr self, out DXGI_OUTPUT_DESC pDesc);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int DuplicateOutputFn(IntPtr self, IntPtr pDevice, out IntPtr ppOutputDuplication);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CreateTexture2DFn(IntPtr self, ref D3D11_TEXTURE2D_DESC pDesc, IntPtr pInitialData, out IntPtr ppTexture2D);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void TexGetDescFn(IntPtr self, out D3D11_TEXTURE2D_DESC pDesc);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void DuplGetDescFn(IntPtr self, out DXGI_OUTDUPL_DESC pDesc);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AcquireNextFrameFn(IntPtr self, uint timeoutInMs, out DXGI_OUTDUPL_FRAME_INFO pFrameInfo, out IntPtr ppDesktopResource);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetFrameDirtyRectsFn(IntPtr self, uint dirtyRectsBufferSize, IntPtr pDirtyRectsBuffer, out uint pDirtyRectsBufferSizeRequired);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetFrameMoveRectsFn(IntPtr self, uint moveRectsBufferSize, IntPtr pMoveRectsBuffer, out uint pMoveRectsBufferSizeRequired);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ReleaseFrameFn(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CtxMapFn(IntPtr self, IntPtr pResource, uint subresource, int mapType, uint mapFlags, out D3D11_MAPPED_SUBRESOURCE pMappedResource);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void CtxUnmapFn(IntPtr self, IntPtr pResource, uint subresource);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void CtxCopySubresourceRegionFn(IntPtr self, IntPtr pDstResource, uint dstSubresource, uint dstX, uint dstY, uint dstZ, IntPtr pSrcResource, uint srcSubresource, ref D3D11_BOX pSrcBox);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate void CtxCopyResourceFn(IntPtr self, IntPtr pDstResource, IntPtr pSrcResource);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DXGI_OUTPUT_DESC
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string DeviceName;
        public RECT DesktopCoordinates;
        [MarshalAs(UnmanagedType.Bool)]
        public bool AttachedToDesktop;
        public int Rotation;
        public IntPtr Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_MODE_DESC
    {
        public uint Width;
        public uint Height;
        public uint RefreshRateNumerator;
        public uint RefreshRateDenominator;
        public int Format;
        public int ScanlineOrdering;
        public int Scaling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_OUTDUPL_DESC
    {
        public DXGI_MODE_DESC ModeDesc;
        public int Rotation;
        [MarshalAs(UnmanagedType.Bool)]
        public bool DesktopImageInSystemMemory;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_OUTDUPL_POINTER_POSITION
    {
        public POINT Position;
        [MarshalAs(UnmanagedType.Bool)]
        public bool Visible;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DXGI_OUTDUPL_FRAME_INFO
    {
        public long LastPresentTime;
        public long LastMouseUpdateTime;
        public uint AccumulatedFrames;
        [MarshalAs(UnmanagedType.Bool)]
        public bool RectsCoalesced;
        [MarshalAs(UnmanagedType.Bool)]
        public bool ProtectedContentMaskedOut;
        public DXGI_OUTDUPL_POINTER_POSITION PointerPosition;
        public uint TotalMetadataBufferSize;
        public uint PointerShapeBufferSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_TEXTURE2D_DESC
    {
        public uint Width;
        public uint Height;
        public uint MipLevels;
        public uint ArraySize;
        public int Format;
        public uint SampleCount;
        public uint SampleQuality;
        public int Usage;
        public uint BindFlags;
        public uint CPUAccessFlags;
        public uint MiscFlags;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_MAPPED_SUBRESOURCE
    {
        public IntPtr pData;
        public uint RowPitch;
        public uint DepthPitch;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct D3D11_BOX
    {
        public uint Left;
        public uint Top;
        public uint Front;
        public uint Right;
        public uint Bottom;
        public uint Back;
    }

    private const int DXGI_ERROR_NOT_FOUND = unchecked((int)0x887A0002);
    private const int DXGI_ERROR_INVALID_CALL = unchecked((int)0x887A0001);
    private const int DXGI_ERROR_UNSUPPORTED = unchecked((int)0x887A0004);
    private const int DXGI_ERROR_ACCESS_LOST = unchecked((int)0x887A0026);
    private const int DXGI_ERROR_WAIT_TIMEOUT = unchecked((int)0x887A0027);
    private const int DXGI_ERROR_SESSION_DISCONNECTED = unchecked((int)0x887A0028);
    private const int DXGI_ERROR_ACCESS_DENIED = unchecked((int)0x887A002B);
    private const int E_ACCESSDENIED = unchecked((int)0x80070005);
    private static readonly Guid IID_IDXGIFactory1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
    private static readonly Guid IID_IDXGIOutput1 = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
    private static readonly Guid IID_ID3D11Texture2D = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");

    private static IntPtr Vtbl(IntPtr obj, int slot)
    {
        IntPtr vt = Marshal.ReadIntPtr(obj);
        return Marshal.ReadIntPtr(vt, slot * IntPtr.Size);
    }

    private static void SafeRelease(ref IntPtr ptr)
    {
        if (ptr != IntPtr.Zero)
        {
            try { Marshal.Release(ptr); } catch { }
            ptr = IntPtr.Zero;
        }
    }

    private sealed class DxgiDuplicator : IDisposable
    {
        private IntPtr device = IntPtr.Zero;
        private IntPtr context = IntPtr.Zero;
        private IntPtr duplication = IntPtr.Zero;
        private IntPtr stagingTex = IntPtr.Zero;

        private AcquireNextFrameFn acquireFn = null;
        private GetFrameDirtyRectsFn dirtyRectsFn = null;
        private GetFrameMoveRectsFn moveRectsFn = null;
        private ReleaseFrameFn releaseFn = null;
        private CtxMapFn mapFn = null;
        private CtxUnmapFn unmapFn = null;
        private CtxCopySubresourceRegionFn copyRegionFn = null;
        private CtxCopyResourceFn copyResFn = null;

        private int initMonX = 0;
        private int initMonY = 0;
        private int srcW = 0;
        private int srcH = 0;
        private int stagingW = 0;
        private int stagingH = 0;
        private bool hasFrame = false;

        private int[] cleanPixels = null;
        private int[] xMap = null;
        private int[] yMap = null;
        private int mapSrcW = 0;
        private int mapSrcH = 0;
        private int mapDstW = 0;
        private int mapDstH = 0;

        private byte[] metaBuf = new byte[16384];
        private List<RECT> rawRects = new List<RECT>(24);
        private int lastCursorX = -9999;
        private int lastCursorY = -9999;
        private IntPtr lastCursorHandle = IntPtr.Zero;
        private bool lastCursorVisible = false;
        private int lastDrawnCursorX = -9999;
        private int lastDrawnCursorY = -9999;
        private int cachedHotX = 0;
        private int cachedHotY = 0;
        private IntPtr cachedCursorHandle = IntPtr.Zero;

        public bool Initialized { get { return duplication != IntPtr.Zero && stagingTex != IntPtr.Zero; } }
        public int SourceWidth { get { return srcW; } }
        public int SourceHeight { get { return srcH; } }

        public bool MatchesMonitor(int sx, int sy, int w, int h)
        {
            return Initialized && initMonX == sx && initMonY == sy && srcW == w && srcH == h;
        }

        public bool Init(int sx, int sy, int w, int h, out string reason)
        {
            Dispose();
            reason = null;
            IntPtr factory = IntPtr.Zero;
            IntPtr matchedAdapter = IntPtr.Zero;
            IntPtr matchedOutput = IntPtr.Zero;
            IntPtr output1 = IntPtr.Zero;
            try
            {
                Guid fIid = IID_IDXGIFactory1;
                int hr = CreateDXGIFactory1(ref fIid, out factory);
                if (hr != 0 || factory == IntPtr.Zero)
                {
                    reason = "dxgi_factory_hr_" + hr.ToString("X8", CultureInfo.InvariantCulture);
                    return false;
                }

                EnumAdapters1Fn enumAdapters = (EnumAdapters1Fn)Marshal.GetDelegateForFunctionPointer(Vtbl(factory, 12), typeof(EnumAdapters1Fn));
                for (uint ai = 0; ai < 16; ai++)
                {
                    IntPtr adapter = IntPtr.Zero;
                    int ahr = enumAdapters(factory, ai, out adapter);
                    if (ahr == DXGI_ERROR_NOT_FOUND || adapter == IntPtr.Zero) break;
                    if (ahr != 0)
                    {
                        SafeRelease(ref adapter);
                        continue;
                    }

                    EnumOutputsFn enumOutputs = (EnumOutputsFn)Marshal.GetDelegateForFunctionPointer(Vtbl(adapter, 7), typeof(EnumOutputsFn));
                    for (uint oi = 0; oi < 16; oi++)
                    {
                        IntPtr output = IntPtr.Zero;
                        int ohr = enumOutputs(adapter, oi, out output);
                        if (ohr == DXGI_ERROR_NOT_FOUND || output == IntPtr.Zero) break;
                        if (ohr != 0)
                        {
                            SafeRelease(ref output);
                            continue;
                        }

                        OutputGetDescFn getDesc = (OutputGetDescFn)Marshal.GetDelegateForFunctionPointer(Vtbl(output, 7), typeof(OutputGetDescFn));
                        DXGI_OUTPUT_DESC desc;
                        if (getDesc(output, out desc) == 0 && desc.AttachedToDesktop)
                        {
                            int dw = desc.DesktopCoordinates.Right - desc.DesktopCoordinates.Left;
                            int dh = desc.DesktopCoordinates.Bottom - desc.DesktopCoordinates.Top;
                            if (desc.DesktopCoordinates.Left == sx && desc.DesktopCoordinates.Top == sy && dw == w && dh == h)
                            {
                                if (desc.Rotation != 1 && desc.Rotation != 0)
                                {
                                    SafeRelease(ref output);
                                    SafeRelease(ref adapter);
                                    reason = "dxgi_rotated_display";
                                    return false;
                                }
                                matchedAdapter = adapter;
                                matchedOutput = output;
                                adapter = IntPtr.Zero;
                                output = IntPtr.Zero;
                                break;
                            }
                        }
                        SafeRelease(ref output);
                    }
                    SafeRelease(ref adapter);
                    if (matchedOutput != IntPtr.Zero) break;
                }

                if (matchedAdapter == IntPtr.Zero || matchedOutput == IntPtr.Zero)
                {
                    reason = "dxgi_output_not_found";
                    return false;
                }

                int[] levels = new int[] { 0xb100, 0xb000, 0xa100, 0xa000, 0x9300 };
                int pickedLevel = 0;
                hr = D3D11CreateDevice(matchedAdapter, 0, IntPtr.Zero, 0x20, levels, (uint)levels.Length, 7, out device, out pickedLevel, out context);
                if (hr != 0 || device == IntPtr.Zero || context == IntPtr.Zero)
                {
                    reason = "dxgi_d3d11_hr_" + hr.ToString("X8", CultureInfo.InvariantCulture);
                    Dispose();
                    return false;
                }

                Guid o1Iid = IID_IDXGIOutput1;
                hr = Marshal.QueryInterface(matchedOutput, ref o1Iid, out output1);
                if (hr != 0 || output1 == IntPtr.Zero)
                {
                    reason = "dxgi_output1_unsupported";
                    Dispose();
                    return false;
                }

                DuplicateOutputFn dupFn = (DuplicateOutputFn)Marshal.GetDelegateForFunctionPointer(Vtbl(output1, 22), typeof(DuplicateOutputFn));
                hr = dupFn(output1, device, out duplication);
                if (hr != 0 || duplication == IntPtr.Zero)
                {
                    if (hr == DXGI_ERROR_UNSUPPORTED) reason = "dxgi_unsupported";
                    else if (hr == DXGI_ERROR_ACCESS_DENIED || hr == E_ACCESSDENIED) reason = "dxgi_access_denied";
                    else if (hr == DXGI_ERROR_SESSION_DISCONNECTED) reason = "dxgi_session_disconnected";
                    else reason = "dxgi_dup_hr_" + hr.ToString("X8", CultureInfo.InvariantCulture);
                    Dispose();
                    return false;
                }

                DuplGetDescFn duplGetDesc = (DuplGetDescFn)Marshal.GetDelegateForFunctionPointer(Vtbl(duplication, 7), typeof(DuplGetDescFn));
                DXGI_OUTDUPL_DESC ddesc;
                duplGetDesc(duplication, out ddesc);
                if (ddesc.Rotation != 1 && ddesc.Rotation != 0)
                {
                    reason = "dxgi_rotated_display";
                    Dispose();
                    return false;
                }

                srcW = ddesc.ModeDesc.Width > 0 ? (int)ddesc.ModeDesc.Width : w;
                srcH = ddesc.ModeDesc.Height > 0 ? (int)ddesc.ModeDesc.Height : h;
                if (srcW != w || srcH != h)
                {
                    reason = "dxgi_size_mismatch";
                    Dispose();
                    return false;
                }

                D3D11_TEXTURE2D_DESC sdesc = new D3D11_TEXTURE2D_DESC();
                sdesc.Width = (uint)srcW;
                sdesc.Height = (uint)srcH;
                sdesc.MipLevels = 1;
                sdesc.ArraySize = 1;
                sdesc.Format = 87; // DXGI_FORMAT_B8G8R8A8_UNORM
                sdesc.SampleCount = 1;
                sdesc.SampleQuality = 0;
                sdesc.Usage = 3; // D3D11_USAGE_STAGING
                sdesc.BindFlags = 0;
                sdesc.CPUAccessFlags = 0x20000; // D3D11_CPU_ACCESS_READ
                sdesc.MiscFlags = 0;

                CreateTexture2DFn createTex = (CreateTexture2DFn)Marshal.GetDelegateForFunctionPointer(Vtbl(device, 5), typeof(CreateTexture2DFn));
                hr = createTex(device, ref sdesc, IntPtr.Zero, out stagingTex);
                if (hr != 0 || stagingTex == IntPtr.Zero)
                {
                    reason = "dxgi_staging_hr_" + hr.ToString("X8", CultureInfo.InvariantCulture);
                    Dispose();
                    return false;
                }

                stagingW = srcW;
                stagingH = srcH;
                initMonX = sx;
                initMonY = sy;
                hasFrame = false;
                lastCursorX = -9999;
                lastCursorY = -9999;
                lastCursorHandle = IntPtr.Zero;
                lastCursorVisible = false;
                lastDrawnCursorX = -9999;
                lastDrawnCursorY = -9999;

                acquireFn = (AcquireNextFrameFn)Marshal.GetDelegateForFunctionPointer(Vtbl(duplication, 8), typeof(AcquireNextFrameFn));
                dirtyRectsFn = (GetFrameDirtyRectsFn)Marshal.GetDelegateForFunctionPointer(Vtbl(duplication, 9), typeof(GetFrameDirtyRectsFn));
                moveRectsFn = (GetFrameMoveRectsFn)Marshal.GetDelegateForFunctionPointer(Vtbl(duplication, 10), typeof(GetFrameMoveRectsFn));
                releaseFn = (ReleaseFrameFn)Marshal.GetDelegateForFunctionPointer(Vtbl(duplication, 14), typeof(ReleaseFrameFn));
                mapFn = (CtxMapFn)Marshal.GetDelegateForFunctionPointer(Vtbl(context, 14), typeof(CtxMapFn));
                unmapFn = (CtxUnmapFn)Marshal.GetDelegateForFunctionPointer(Vtbl(context, 15), typeof(CtxUnmapFn));
                copyRegionFn = (CtxCopySubresourceRegionFn)Marshal.GetDelegateForFunctionPointer(Vtbl(context, 46), typeof(CtxCopySubresourceRegionFn));
                copyResFn = (CtxCopyResourceFn)Marshal.GetDelegateForFunctionPointer(Vtbl(context, 47), typeof(CtxCopyResourceFn));

                int cleanCount = srcW * srcH;
                if (cleanPixels == null || cleanPixels.Length != cleanCount)
                {
                    cleanPixels = new int[cleanCount];
                }
                return true;
            }
            catch (DllNotFoundException)
            {
                reason = "dxgi_dll_missing";
                Dispose();
                return false;
            }
            catch (EntryPointNotFoundException)
            {
                reason = "dxgi_entrypoint_missing";
                Dispose();
                return false;
            }
            catch (Exception ex)
            {
                reason = "dxgi_init_err_" + ex.GetType().Name;
                Dispose();
                return false;
            }
            finally
            {
                SafeRelease(ref output1);
                SafeRelease(ref matchedOutput);
                SafeRelease(ref matchedAdapter);
                SafeRelease(ref factory);
            }
        }

        private void EnsureScaleMaps(int targetW, int targetH)
        {
            if (xMap == null || xMap.Length != targetW || mapSrcW != srcW || mapDstW != targetW)
            {
                xMap = new int[targetW];
                for (int dx = 0; dx < targetW; dx++)
                {
                    int mapped = (int)(((long)dx * (long)srcW) / targetW);
                    if (mapped >= srcW) mapped = srcW - 1;
                    xMap[dx] = mapped;
                }
                mapSrcW = srcW;
                mapDstW = targetW;
            }
            if (yMap == null || yMap.Length != targetH || mapSrcH != srcH || mapDstH != targetH)
            {
                yMap = new int[targetH];
                for (int dy = 0; dy < targetH; dy++)
                {
                    int mapped = (int)(((long)dy * (long)srcH) / targetH);
                    if (mapped >= srcH) mapped = srcH - 1;
                    yMap[dy] = mapped;
                }
                mapSrcH = srcH;
                mapDstH = targetH;
            }
        }

        private unsafe void CopyCleanRectToOutput(int[] outBuf, int targetW, int targetH, int rx, int ry, int rw, int rh)
        {
            int x0 = Math.Max(0, rx);
            int y0 = Math.Max(0, ry);
            int x1 = Math.Min(targetW, rx + rw);
            int y1 = Math.Min(targetH, ry + rh);
            if (x1 <= x0 || y1 <= y0) return;

            fixed (int* pClean = cleanPixels)
            fixed (int* pDst = outBuf)
            {
                if (srcW == targetW && srcH == targetH)
                {
                    int span = x1 - x0;
                    for (int y = y0; y < y1; y++)
                    {
                        CopyRowWords(pClean + y * srcW + x0, pDst + y * targetW + x0, span);
                    }
                }
                else
                {
                    EnsureScaleMaps(targetW, targetH);
                    bool use2xBox = (srcW >= targetW + (targetW >> 1)) && (srcH >= targetH + (targetH >> 1));
                    int maxSrcX = srcW - 1;
                    int maxSrcY = srcH - 1;
                    fixed (int* pXMap = xMap)
                    fixed (int* pYMap = yMap)
                    {
                        if (use2xBox)
                        {
                            for (int dy = y0; dy < y1; dy++)
                            {
                                int sy0 = pYMap[dy];
                                int sy1 = sy0 < maxSrcY ? sy0 + 1 : sy0;
                                int* sr0 = pClean + sy0 * srcW;
                                int* sr1 = pClean + sy1 * srcW;
                                int* dr = pDst + dy * targetW;
                                for (int dx = x0; dx < x1; dx++)
                                {
                                    int sx0 = pXMap[dx];
                                    int sx1 = sx0 < maxSrcX ? sx0 + 1 : sx0;
                                    int p00 = sr0[sx0];
                                    int p01 = sr0[sx1];
                                    int p10 = sr1[sx0];
                                    int p11 = sr1[sx1];
                                    int h0 = (((p00 ^ p01) & 0xFEFEFE) >> 1) + (p00 & p01);
                                    int h1 = (((p10 ^ p11) & 0xFEFEFE) >> 1) + (p10 & p11);
                                    dr[dx] = (((h0 ^ h1) & 0xFEFEFE) >> 1) + (h0 & h1);
                                }
                            }
                        }
                        else
                        {
                            for (int dy = y0; dy < y1; dy++)
                            {
                                int* sr = pClean + pYMap[dy] * srcW;
                                int* dr = pDst + dy * targetW;
                                for (int dx = x0; dx < x1; dx++)
                                {
                                    int sx0 = pXMap[dx];
                                    int sx1 = sx0 < maxSrcX ? sx0 + 1 : sx0;
                                    int a = sr[sx0];
                                    int b = sr[sx1];
                                    dr[dx] = (((a ^ b) & 0xFEFEFE) >> 1) + (a & b);
                                }
                            }
                        }
                    }
                }
            }
        }

        private unsafe void DrawCursorOverlay(int[] outBuf, int targetW, int targetH, int curX, int curY, IntPtr hCursor, bool visible)
        {
            if (!visible) return;
            int relX = (srcW == targetW) ? (curX - initMonX) : (int)(((long)(curX - initMonX) * targetW) / Math.Max(1, srcW));
            int relY = (srcH == targetH) ? (curY - initMonY) : (int)(((long)(curY - initMonY) * targetH) / Math.Max(1, srcH));
            if (relX < -32 || relY < -32 || relX >= targetW + 32 || relY >= targetH + 32) return;

            int hotX = 0;
            int hotY = 0;
            if (hCursor != IntPtr.Zero)
            {
                if (hCursor == cachedCursorHandle)
                {
                    hotX = cachedHotX;
                    hotY = cachedHotY;
                }
                else
                {
                    IntPtr hCopy = CopyIcon(hCursor);
                    if (hCopy != IntPtr.Zero)
                    {
                        try
                        {
                            ICONINFO ii;
                            if (GetIconInfo(hCopy, out ii))
                            {
                                hotX = ii.xHotspot;
                                hotY = ii.yHotspot;
                                if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                                if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
                            }
                            cachedCursorHandle = hCursor;
                            cachedHotX = hotX;
                            cachedHotY = hotY;
                        }
                        finally
                        {
                            DestroyIcon(hCopy);
                        }
                    }
                }
            }

            int drawX = relX - hotX;
            int drawY = relY - hotY;
            int padX = Math.Max(0, drawX);
            int padY = Math.Max(0, drawY);
            int patchW = Math.Min(targetW, drawX + 48) - padX;
            int patchH = Math.Min(targetH, drawY + 48) - padY;
            if (patchW <= 0 || patchH <= 0) return;

            IntPtr memDc = IntPtr.Zero;
            IntPtr hDib = IntPtr.Zero;
            IntPtr oldObj = IntPtr.Zero;
            try
            {
                memDc = CreateCompatibleDC(IntPtr.Zero);
                if (memDc == IntPtr.Zero) return;
                BITMAPINFO bmi = new BITMAPINFO();
                bmi.bmiHeader.biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = patchW;
                bmi.bmiHeader.biHeight = -patchH;
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = 0;
                IntPtr dibBits;
                hDib = CreateDIBSection(memDc, ref bmi, 0, out dibBits, IntPtr.Zero, 0);
                if (hDib == IntPtr.Zero || dibBits == IntPtr.Zero) return;
                oldObj = SelectObject(memDc, hDib);

                fixed (int* pDst = outBuf)
                {
                    int* pPatch = (int*)dibBits.ToPointer();
                    for (int y = 0; y < patchH; y++)
                    {
                        CopyRowWords(pDst + (padY + y) * targetW + padX, pPatch + y * patchW, patchW);
                    }
                }

                IntPtr iconToDraw = hCursor != IntPtr.Zero ? hCursor : LoadCursor(IntPtr.Zero, new IntPtr(32512));
                if (iconToDraw != IntPtr.Zero)
                {
                    DrawIconEx(memDc, drawX - padX, drawY - padY, iconToDraw, 0, 0, 0, IntPtr.Zero, 0x0003);
                    GdiFlush();
                    fixed (int* pDst = outBuf)
                    {
                        int* pPatch = (int*)dibBits.ToPointer();
                        for (int y = 0; y < patchH; y++)
                        {
                            CopyRowWords(pPatch + y * patchW, pDst + (padY + y) * targetW + padX, patchW);
                        }
                    }
                    lastDrawnCursorX = drawX;
                    lastDrawnCursorY = drawY;
                }
            }
            catch { }
            finally
            {
                if (memDc != IntPtr.Zero)
                {
                    if (oldObj != IntPtr.Zero) SelectObject(memDc, oldObj);
                    if (hDib != IntPtr.Zero) DeleteObject(hDib);
                    DeleteDC(memDc);
                }
                else if (hDib != IntPtr.Zero)
                {
                    DeleteObject(hDib);
                }
            }
        }

        private RECT MapAndClampToTarget(RECT r, int targetW, int targetH)
        {
            RECT outR = new RECT();
            int rx0 = (srcW == targetW) ? r.Left : (int)(((long)r.Left * targetW) / Math.Max(1, srcW));
            int ry0 = (srcH == targetH) ? r.Top : (int)(((long)r.Top * targetH) / Math.Max(1, srcH));
            int rx1 = (srcW == targetW) ? r.Right : (int)(((long)r.Right * targetW + srcW - 1) / Math.Max(1, srcW));
            int ry1 = (srcH == targetH) ? r.Bottom : (int)(((long)r.Bottom * targetH + srcH - 1) / Math.Max(1, srcH));
            outR.Left = Math.Max(0, ((rx0 - 2) / 8) * 8);
            outR.Top = Math.Max(0, ((ry0 - 2) / 8) * 8);
            outR.Right = Math.Min(targetW, ((rx1 + 9) / 8) * 8);
            outR.Bottom = Math.Min(targetH, ((ry1 + 9) / 8) * 8);
            return outR;
        }

        private void AddMergedRect(List<RECT> list, RECT nr)
        {
            if (nr.Right <= nr.Left || nr.Bottom <= nr.Top) return;
            for (int i = 0; i < list.Count; i++)
            {
                RECT ex = list[i];
                if (nr.Left <= ex.Right + 16 && nr.Right >= ex.Left - 16 &&
                    nr.Top <= ex.Bottom + 16 && nr.Bottom >= ex.Top - 16)
                {
                    ex.Left = Math.Min(ex.Left, nr.Left);
                    ex.Top = Math.Min(ex.Top, nr.Top);
                    ex.Right = Math.Max(ex.Right, nr.Right);
                    ex.Bottom = Math.Max(ex.Bottom, nr.Bottom);
                    list[i] = ex;
                    return;
                }
            }
            list.Add(nr);
        }

        // status: 0 = OK (new pixels in outBuf), 1 = Unchanged, 2 = Fatal/AccessLost (fallback to GDI)
        public unsafe int Acquire(
            ref int[] outBuf,
            int targetW,
            int targetH,
            bool forceFull,
            bool showCursor,
            out int outRectCount,
            out int[] outRX,
            out int[] outRY,
            out int[] outRW,
            out int[] outRH,
            out bool outFull,
            out string failReason
        )
        {
            outRectCount = 0;
            outRX = rectXArr;
            outRY = rectYArr;
            outRW = rectWArr;
            outRH = rectHArr;
            outFull = false;
            failReason = null;

            int outCount = targetW * targetH;
            bool outSizeChanged = (outBuf == null || outBuf.Length != outCount);
            if (outSizeChanged)
            {
                outBuf = new int[outCount];
            }

            uint timeoutMs = hasFrame ? 25u : 150u;
            DXGI_OUTDUPL_FRAME_INFO frameInfo;
            IntPtr desktopRes = IntPtr.Zero;
            IntPtr desktopTex = IntPtr.Zero;
            bool frameAcquired = false;
            bool mapped = false;
            try
            {
                int hr = acquireFn(duplication, timeoutMs, out frameInfo, out desktopRes);
                if (hr == DXGI_ERROR_WAIT_TIMEOUT)
                {
                    if (!hasFrame)
                    {
                        // No first DXGI frame yet; return transient unchanged/miss so caller can GDI once without tearing down DXGI
                        return 3;
                    }
                    // Check if cursor moved locally even without DWM present
                    CURSORINFO ciWait = new CURSORINFO();
                    ciWait.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                    bool hasCiWait = GetCursorInfo(ref ciWait) && (ciWait.flags & 1) != 0;
                    int curXW = hasCiWait ? ciWait.ptScreenPos.X : lastCursorX;
                    int curYW = hasCiWait ? ciWait.ptScreenPos.Y : lastCursorY;
                    IntPtr hCurW = hasCiWait ? ciWait.hCursor : IntPtr.Zero;
                    bool curChangedW = showCursor && (hasCiWait != lastCursorVisible || curXW != lastCursorX || curYW != lastCursorY || hCurW != lastCursorHandle);
                    if (!curChangedW && !forceFull && !outSizeChanged)
                    {
                        return 1;
                    }
                    if (forceFull || outSizeChanged)
                    {
                        CopyCleanRectToOutput(outBuf, targetW, targetH, 0, 0, targetW, targetH);
                        DrawCursorOverlay(outBuf, targetW, targetH, curXW, curYW, hCurW, showCursor && hasCiWait);
                        lastCursorX = curXW;
                        lastCursorY = curYW;
                        lastCursorVisible = hasCiWait;
                        lastCursorHandle = hCurW;
                        outFull = true;
                        return 0;
                    }
                    // Cursor-only dirty update
                    List<RECT> curRects = new List<RECT>(2);
                    if (lastDrawnCursorX > -1000 && lastDrawnCursorY > -1000)
                    {
                        RECT oldR = new RECT();
                        oldR.Left = Math.Max(0, lastDrawnCursorX - 2);
                        oldR.Top = Math.Max(0, lastDrawnCursorY - 2);
                        oldR.Right = Math.Min(targetW, lastDrawnCursorX + 50);
                        oldR.Bottom = Math.Min(targetH, lastDrawnCursorY + 50);
                        CopyCleanRectToOutput(outBuf, targetW, targetH, oldR.Left, oldR.Top, oldR.Right - oldR.Left, oldR.Bottom - oldR.Top);
                        AddMergedRect(curRects, oldR);
                    }
                    DrawCursorOverlay(outBuf, targetW, targetH, curXW, curYW, hCurW, hasCiWait);
                    if (lastDrawnCursorX > -1000 && lastDrawnCursorY > -1000)
                    {
                        RECT newR = new RECT();
                        newR.Left = Math.Max(0, lastDrawnCursorX - 2);
                        newR.Top = Math.Max(0, lastDrawnCursorY - 2);
                        newR.Right = Math.Min(targetW, lastDrawnCursorX + 50);
                        newR.Bottom = Math.Min(targetH, lastDrawnCursorY + 50);
                        AddMergedRect(curRects, newR);
                    }
                    lastCursorX = curXW;
                    lastCursorY = curYW;
                    lastCursorVisible = hasCiWait;
                    lastCursorHandle = hCurW;
                    outRectCount = Math.Min(curRects.Count, rectXArr.Length);
                    for (int i = 0; i < outRectCount; i++)
                    {
                        outRX[i] = curRects[i].Left;
                        outRY[i] = curRects[i].Top;
                        outRW[i] = Math.Max(1, curRects[i].Right - curRects[i].Left);
                        outRH[i] = Math.Max(1, curRects[i].Bottom - curRects[i].Top);
                    }
                    return outRectCount > 0 ? 0 : 1;
                }
                if (hr != 0 || desktopRes == IntPtr.Zero)
                {
                    if (hr == DXGI_ERROR_ACCESS_LOST) failReason = "dxgi_access_lost";
                    else if (hr == DXGI_ERROR_SESSION_DISCONNECTED) failReason = "dxgi_session_disconnected";
                    else if (hr == DXGI_ERROR_INVALID_CALL) failReason = "dxgi_invalid_call";
                    else failReason = "dxgi_acquire_hr_" + hr.ToString("X8", CultureInfo.InvariantCulture);
                    return 2;
                }
                frameAcquired = true;

                // Track cursor position
                CURSORINFO ci = new CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                bool hasCi = GetCursorInfo(ref ci) && (ci.flags & 1) != 0;
                int curX = hasCi ? ci.ptScreenPos.X : (initMonX + frameInfo.PointerPosition.Position.X);
                int curY = hasCi ? ci.ptScreenPos.Y : (initMonY + frameInfo.PointerPosition.Position.Y);
                bool curVis = hasCi || frameInfo.PointerPosition.Visible;
                IntPtr curHandle = hasCi ? ci.hCursor : IntPtr.Zero;
                bool curChanged = showCursor && (curVis != lastCursorVisible || curX != lastCursorX || curY != lastCursorY || curHandle != lastCursorHandle);

                // Pointer-only update (no desktop pixel changes)
                if (hasFrame && !forceFull && !outSizeChanged && frameInfo.LastPresentTime == 0 && frameInfo.TotalMetadataBufferSize == 0)
                {
                    if (!curChanged) return 1;
                    List<RECT> curRects2 = new List<RECT>(2);
                    if (lastDrawnCursorX > -1000 && lastDrawnCursorY > -1000)
                    {
                        RECT oldR = new RECT();
                        oldR.Left = Math.Max(0, lastDrawnCursorX - 2);
                        oldR.Top = Math.Max(0, lastDrawnCursorY - 2);
                        oldR.Right = Math.Min(targetW, lastDrawnCursorX + 50);
                        oldR.Bottom = Math.Min(targetH, lastDrawnCursorY + 50);
                        CopyCleanRectToOutput(outBuf, targetW, targetH, oldR.Left, oldR.Top, oldR.Right - oldR.Left, oldR.Bottom - oldR.Top);
                        AddMergedRect(curRects2, oldR);
                    }
                    DrawCursorOverlay(outBuf, targetW, targetH, curX, curY, curHandle, curVis);
                    if (lastDrawnCursorX > -1000 && lastDrawnCursorY > -1000)
                    {
                        RECT newR = new RECT();
                        newR.Left = Math.Max(0, lastDrawnCursorX - 2);
                        newR.Top = Math.Max(0, lastDrawnCursorY - 2);
                        newR.Right = Math.Min(targetW, lastDrawnCursorX + 50);
                        newR.Bottom = Math.Min(targetH, lastDrawnCursorY + 50);
                        AddMergedRect(curRects2, newR);
                    }
                    lastCursorX = curX;
                    lastCursorY = curY;
                    lastCursorVisible = curVis;
                    lastCursorHandle = curHandle;
                    outRectCount = Math.Min(curRects2.Count, rectXArr.Length);
                    for (int i = 0; i < outRectCount; i++)
                    {
                        outRX[i] = curRects2[i].Left;
                        outRY[i] = curRects2[i].Top;
                        outRW[i] = Math.Max(1, curRects2[i].Right - curRects2[i].Left);
                        outRH[i] = Math.Max(1, curRects2[i].Bottom - curRects2[i].Top);
                    }
                    return outRectCount > 0 ? 0 : 1;
                }

                Guid texIid = IID_ID3D11Texture2D;
                hr = Marshal.QueryInterface(desktopRes, ref texIid, out desktopTex);
                if (hr != 0 || desktopTex == IntPtr.Zero)
                {
                    failReason = "dxgi_tex_qi_failed";
                    return 2;
                }

                TexGetDescFn texGetDesc = (TexGetDescFn)Marshal.GetDelegateForFunctionPointer(Vtbl(desktopTex, 10), typeof(TexGetDescFn));
                D3D11_TEXTURE2D_DESC tdesc;
                texGetDesc(desktopTex, out tdesc);
                if ((int)tdesc.Width != stagingW || (int)tdesc.Height != stagingH || tdesc.Format != 87)
                {
                    failReason = tdesc.Format != 87 ? ("dxgi_fmt_" + tdesc.Format) : "dxgi_resolution_changed";
                    return 2;
                }

                rawRects.Clear();
                bool needFullCopy = !hasFrame || forceFull || outSizeChanged || frameInfo.RectsCoalesced || frameInfo.TotalMetadataBufferSize == 0;

                if (!needFullCopy)
                {
                    int metaNeed = (int)frameInfo.TotalMetadataBufferSize;
                    if (metaBuf.Length < metaNeed)
                    {
                        metaBuf = new byte[Math.Max(metaNeed, metaBuf.Length * 2)];
                    }
                    GCHandle metaPin = default(GCHandle);
                    try
                    {
                        metaPin = GCHandle.Alloc(metaBuf, GCHandleType.Pinned);
                        IntPtr metaPtr = metaPin.AddrOfPinnedObject();
                        uint moveBytes = 0;
                        int mhr = moveRectsFn(duplication, (uint)metaNeed, metaPtr, out moveBytes);
                        if (mhr == 0 && moveBytes >= 24)
                        {
                            int moveCount = (int)(moveBytes / 24u);
                            for (int i = 0; i < moveCount; i++)
                            {
                                int off = i * 24 + 8; // DestinationRect starts after POINT SourcePoint (8B)
                                RECT mr = new RECT();
                                mr.Left = Math.Max(0, BitConverter.ToInt32(metaBuf, off));
                                mr.Top = Math.Max(0, BitConverter.ToInt32(metaBuf, off + 4));
                                mr.Right = Math.Min(srcW, BitConverter.ToInt32(metaBuf, off + 8));
                                mr.Bottom = Math.Min(srcH, BitConverter.ToInt32(metaBuf, off + 12));
                                if (mr.Right > mr.Left && mr.Bottom > mr.Top)
                                {
                                    rawRects.Add(mr);
                                }
                            }
                        }
                        int dirtyOffset = (int)moveBytes;
                        uint dirtyRemain = metaNeed > dirtyOffset ? (uint)(metaNeed - dirtyOffset) : 0u;
                        if (dirtyRemain >= 16)
                        {
                            uint dirtyBytes = 0;
                            IntPtr dirtyPtr = new IntPtr(metaPtr.ToInt64() + dirtyOffset);
                            int dhr = dirtyRectsFn(duplication, dirtyRemain, dirtyPtr, out dirtyBytes);
                            if (dhr == 0 && dirtyBytes >= 16)
                            {
                                int dCount = (int)(dirtyBytes / 16u);
                                for (int i = 0; i < dCount; i++)
                                {
                                    int off = dirtyOffset + i * 16;
                                    RECT dr = new RECT();
                                    dr.Left = Math.Max(0, BitConverter.ToInt32(metaBuf, off));
                                    dr.Top = Math.Max(0, BitConverter.ToInt32(metaBuf, off + 4));
                                    dr.Right = Math.Min(srcW, BitConverter.ToInt32(metaBuf, off + 8));
                                    dr.Bottom = Math.Min(srcH, BitConverter.ToInt32(metaBuf, off + 12));
                                    if (dr.Right > dr.Left && dr.Bottom > dr.Top)
                                    {
                                        rawRects.Add(dr);
                                    }
                                }
                            }
                        }
                    }
                    finally
                    {
                        if (metaPin.IsAllocated) metaPin.Free();
                    }

                    if (rawRects.Count == 0)
                    {
                        if (!curChanged) return 1;
                    }
                    else if (rawRects.Count > 24)
                    {
                        needFullCopy = true;
                    }
                    else
                    {
                        long area = 0;
                        for (int i = 0; i < rawRects.Count; i++)
                        {
                            RECT rr = rawRects[i];
                            area += (long)(rr.Right - rr.Left) * (long)(rr.Bottom - rr.Top);
                        }
                        if (area * 100L >= (long)srcW * (long)srcH * 58L)
                        {
                            needFullCopy = true;
                        }
                    }
                }

                if (needFullCopy)
                {
                    copyResFn(context, stagingTex, desktopTex);
                }
                else
                {
                    for (int i = 0; i < rawRects.Count; i++)
                    {
                        RECT rr = rawRects[i];
                        D3D11_BOX box = new D3D11_BOX();
                        box.Left = (uint)rr.Left;
                        box.Top = (uint)rr.Top;
                        box.Front = 0;
                        box.Right = (uint)rr.Right;
                        box.Bottom = (uint)rr.Bottom;
                        box.Back = 1;
                        copyRegionFn(context, stagingTex, 0, (uint)rr.Left, (uint)rr.Top, 0, desktopTex, 0, ref box);
                    }
                }

                D3D11_MAPPED_SUBRESOURCE mapInfo;
                hr = mapFn(context, stagingTex, 0, 1, 0, out mapInfo);
                if (hr != 0 || mapInfo.pData == IntPtr.Zero)
                {
                    failReason = "dxgi_map_hr_" + hr.ToString("X8", CultureInfo.InvariantCulture);
                    return 2;
                }
                mapped = true;

                int pitchInts = (int)(mapInfo.RowPitch >> 2);
                int* pSrc = (int*)mapInfo.pData.ToPointer();
                fixed (int* pClean = cleanPixels)
                {
                    if (needFullCopy)
                    {
                        for (int y = 0; y < srcH; y++)
                        {
                            CopyRowWords(pSrc + y * pitchInts, pClean + y * srcW, srcW);
                        }
                    }
                    else
                    {
                        for (int i = 0; i < rawRects.Count; i++)
                        {
                            RECT rr = rawRects[i];
                            int rw = rr.Right - rr.Left;
                            for (int y = rr.Top; y < rr.Bottom; y++)
                            {
                                CopyRowWords(pSrc + y * pitchInts + rr.Left, pClean + y * srcW + rr.Left, rw);
                            }
                        }
                    }
                }
                unmapFn(context, stagingTex, 0);
                mapped = false;
                hasFrame = true;

                // Restore old cursor patch in outBuf if we're doing partial update
                List<RECT> targetDirty = new List<RECT>(16);
                if (!needFullCopy && showCursor && curChanged && lastDrawnCursorX > -1000 && lastDrawnCursorY > -1000)
                {
                    RECT oldCR = new RECT();
                    oldCR.Left = Math.Max(0, lastDrawnCursorX - 2);
                    oldCR.Top = Math.Max(0, lastDrawnCursorY - 2);
                    oldCR.Right = Math.Min(targetW, lastDrawnCursorX + 50);
                    oldCR.Bottom = Math.Min(targetH, lastDrawnCursorY + 50);
                    CopyCleanRectToOutput(outBuf, targetW, targetH, oldCR.Left, oldCR.Top, oldCR.Right - oldCR.Left, oldCR.Bottom - oldCR.Top);
                    AddMergedRect(targetDirty, oldCR);
                }

                if (needFullCopy)
                {
                    CopyCleanRectToOutput(outBuf, targetW, targetH, 0, 0, targetW, targetH);
                    outFull = true;
                }
                else
                {
                    for (int i = 0; i < rawRects.Count; i++)
                    {
                        RECT tr = MapAndClampToTarget(rawRects[i], targetW, targetH);
                        CopyCleanRectToOutput(outBuf, targetW, targetH, tr.Left, tr.Top, tr.Right - tr.Left, tr.Bottom - tr.Top);
                        AddMergedRect(targetDirty, tr);
                    }
                }

                if (showCursor)
                {
                    DrawCursorOverlay(outBuf, targetW, targetH, curX, curY, curHandle, curVis);
                    if (!needFullCopy && curChanged && lastDrawnCursorX > -1000 && lastDrawnCursorY > -1000)
                    {
                        RECT newCR = new RECT();
                        newCR.Left = Math.Max(0, lastDrawnCursorX - 2);
                        newCR.Top = Math.Max(0, lastDrawnCursorY - 2);
                        newCR.Right = Math.Min(targetW, lastDrawnCursorX + 50);
                        newCR.Bottom = Math.Min(targetH, lastDrawnCursorY + 50);
                        AddMergedRect(targetDirty, newCR);
                    }
                    lastCursorX = curX;
                    lastCursorY = curY;
                    lastCursorVisible = curVis;
                    lastCursorHandle = curHandle;
                }

                if (!needFullCopy)
                {
                    long tArea = 0;
                    for (int i = 0; i < targetDirty.Count; i++)
                    {
                        RECT d = targetDirty[i];
                        tArea += (long)(d.Right - d.Left) * (long)(d.Bottom - d.Top);
                    }
                    if (targetDirty.Count > 12 || tArea * 100L >= (long)targetW * (long)targetH * 58L)
                    {
                        outFull = true;
                        outRectCount = 0;
                    }
                    else
                    {
                        outRectCount = targetDirty.Count;
                        for (int i = 0; i < outRectCount; i++)
                        {
                            outRX[i] = targetDirty[i].Left;
                            outRY[i] = targetDirty[i].Top;
                            outRW[i] = Math.Max(1, targetDirty[i].Right - targetDirty[i].Left);
                            outRH[i] = Math.Max(1, targetDirty[i].Bottom - targetDirty[i].Top);
                        }
                    }
                }
                return 0;
            }
            catch (Exception ex)
            {
                failReason = "dxgi_ex_" + ex.GetType().Name;
                return 2;
            }
            finally
            {
                if (mapped && stagingTex != IntPtr.Zero && context != IntPtr.Zero)
                {
                    try { unmapFn(context, stagingTex, 0); } catch { }
                }
                SafeRelease(ref desktopTex);
                SafeRelease(ref desktopRes);
                if (frameAcquired && duplication != IntPtr.Zero)
                {
                    try { releaseFn(duplication); } catch { }
                }
            }
        }

        public void Dispose()
        {
            hasFrame = false;
            acquireFn = null;
            dirtyRectsFn = null;
            moveRectsFn = null;
            releaseFn = null;
            mapFn = null;
            unmapFn = null;
            copyRegionFn = null;
            copyResFn = null;
            SafeRelease(ref stagingTex);
            SafeRelease(ref duplication);
            SafeRelease(ref context);
            SafeRelease(ref device);
            srcW = 0;
            srcH = 0;
            stagingW = 0;
            stagingH = 0;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public int biSize;
        public int biWidth;
        public int biHeight;
        public short biPlanes;
        public short biBitCount;
        public int biCompression;
        public int biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public int biClrUsed;
        public int biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFO
    {
        public BITMAPINFOHEADER bmiHeader;
        public int bmiColors0;
    }

    private sealed class MonEntry
    {
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public string DeviceName;
        public bool Primary;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CURSORINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ICONINFO
    {
        public bool fIcon;
        public int xHotspot;
        public int yHotspot;
        public IntPtr hbmMask;
        public IntPtr hbmColor;
    }

    private sealed class Win32CaptureWorker
    {
        private readonly AutoResetEvent reqEv = new AutoResetEvent(false);
        private readonly AutoResetEvent doneEv = new AutoResetEvent(false);
        private readonly Thread thread;
        private volatile bool stopping = false;
        public volatile bool Unhealthy = false;

        private int reqMode = 0; // 1 = monitors, 2 = capture
        private int reqX = 0;
        private int reqY = 0;
        private int reqW = 0;
        private int reqH = 0;
        private int reqTargetW = 0;
        private int reqTargetH = 0;
        private bool reqShowCursor = true;

        public bool ResOk = false;
        public int[] ResPixels = null;
        public int ResWidth = 0;
        public int ResHeight = 0;
        public MonEntry[] ResMonitors = null;
        public string ResError = null;

        private int[] xMap = null;
        private int[] yMap = null;
        private int mapSrcW = 0;
        private int mapSrcH = 0;
        private int mapDstW = 0;
        private int mapDstH = 0;

        private bool preferPlainSrcCopy = true;
        private int consecutiveAllBlack = 0;
        private int benchKeyW = 0;
        private int benchKeyH = 0;
        private int benchKeyTW = 0;
        private int benchKeyTH = 0;
        private int benchStep = 0;
        private long benchBitBltTicks = 0;
        private long benchStretchTicks = 0;
        private bool useStretchBlt = false;
        private IntPtr cachedCursorHandle = IntPtr.Zero;
        private int cachedCursorHotX = 0;
        private int cachedCursorHotY = 0;
        private IntPtr memDc = IntPtr.Zero;
        private IntPtr hDib = IntPtr.Zero;
        private IntPtr oldObj = IntPtr.Zero;
        private IntPtr dibBits = IntPtr.Zero;
        private int dibW = 0;
        private int dibH = 0;

        public Win32CaptureWorker()
        {
            thread = new Thread(WorkerLoop);
            thread.IsBackground = true;
            thread.Start();
        }

        private void CleanupGdi()
        {
            try
            {
                if (memDc != IntPtr.Zero)
                {
                    if (oldObj != IntPtr.Zero)
                    {
                        SelectObject(memDc, oldObj);
                        oldObj = IntPtr.Zero;
                    }
                    if (hDib != IntPtr.Zero)
                    {
                        DeleteObject(hDib);
                        hDib = IntPtr.Zero;
                    }
                    DeleteDC(memDc);
                    memDc = IntPtr.Zero;
                }
                else if (hDib != IntPtr.Zero)
                {
                    DeleteObject(hDib);
                    hDib = IntPtr.Zero;
                }
            }
            catch { }
            dibBits = IntPtr.Zero;
            dibW = 0;
            dibH = 0;
        }

        private MonEntry[] EnumerateMonitorsWin32()
        {
            List<MonEntry> list = new List<MonEntry>();
            try
            {
                EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdcMon, ref RECT rcMon, IntPtr data)
                {
                    MONITORINFOEX mi = new MONITORINFOEX();
                    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                    if (GetMonitorInfo(hMon, ref mi))
                    {
                        MonEntry me = new MonEntry();
                        me.X = mi.rcMonitor.Left;
                        me.Y = mi.rcMonitor.Top;
                        me.Width = Math.Max(1, mi.rcMonitor.Right - mi.rcMonitor.Left);
                        me.Height = Math.Max(1, mi.rcMonitor.Bottom - mi.rcMonitor.Top);
                        me.Primary = (mi.dwFlags & 1) != 0;
                        me.DeviceName = mi.szDevice ?? "DISPLAY";
                        list.Add(me);
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }

            if (list.Count > 1)
            {
                list.Sort(delegate(MonEntry a, MonEntry b)
                {
                    if (a.Primary != b.Primary) return a.Primary ? -1 : 1;
                    int cx = a.X.CompareTo(b.X);
                    if (cx != 0) return cx;
                    int cy = a.Y.CompareTo(b.Y);
                    if (cy != 0) return cy;
                    return string.CompareOrdinal(a.DeviceName, b.DeviceName);
                });
            }
            if (list.Count == 0)
            {
                MonEntry fb = new MonEntry();
                fb.X = 0;
                fb.Y = 0;
                fb.Width = Math.Max(640, GetSystemMetrics(0));
                fb.Height = Math.Max(480, GetSystemMetrics(1));
                fb.Primary = true;
                fb.DeviceName = "DISPLAY1";
                list.Add(fb);
            }
            return list.ToArray();
        }

        private bool EnsureDib(IntPtr srcDc, int w, int h)
        {
            if (memDc == IntPtr.Zero)
            {
                memDc = CreateCompatibleDC(srcDc);
                if (memDc == IntPtr.Zero) memDc = CreateCompatibleDC(IntPtr.Zero);
                if (memDc == IntPtr.Zero) return false;
            }
            if (hDib == IntPtr.Zero || dibW != w || dibH != h || dibBits == IntPtr.Zero)
            {
                if (oldObj != IntPtr.Zero)
                {
                    SelectObject(memDc, oldObj);
                    oldObj = IntPtr.Zero;
                }
                if (hDib != IntPtr.Zero)
                {
                    DeleteObject(hDib);
                    hDib = IntPtr.Zero;
                }
                BITMAPINFO bmi = new BITMAPINFO();
                bmi.bmiHeader.biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = w;
                bmi.bmiHeader.biHeight = -h;
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                bmi.bmiHeader.biCompression = 0;
                IntPtr bits;
                IntPtr newDib = CreateDIBSection(memDc, ref bmi, 0, out bits, IntPtr.Zero, 0);
                if (newDib == IntPtr.Zero || bits == IntPtr.Zero)
                {
                    if (newDib != IntPtr.Zero) DeleteObject(newDib);
                    return false;
                }
                hDib = newDib;
                dibBits = bits;
                dibW = w;
                dibH = h;
                oldObj = SelectObject(memDc, hDib);
            }
            return true;
        }

        private unsafe bool IsSampleAllBlack(int w, int h)
        {
            if (dibBits == IntPtr.Zero || w <= 0 || h <= 0) return true;
            int total = w * h;
            int step = Math.Max(1, total / 96);
            int* p = (int*)dibBits.ToPointer();
            for (int i = 0; i < total; i += step)
            {
                if ((p[i] & 0x00FFFFFF) != 0) return false;
            }
            return true;
        }

        private unsafe bool CaptureScreenRegion(int sx, int sy, int w, int h, int targetW, int targetH, bool showCursor)
        {
            if (targetW <= 0) targetW = w;
            if (targetH <= 0) targetH = h;
            bool canTryStretch = (targetW < w || targetH < h) && preferPlainSrcCopy;
            if (benchKeyW != w || benchKeyH != h || benchKeyTW != targetW || benchKeyTH != targetH)
            {
                benchKeyW = w;
                benchKeyH = h;
                benchKeyTW = targetW;
                benchKeyTH = targetH;
                benchStep = canTryStretch ? 0 : 6;
                benchBitBltTicks = 0;
                benchStretchTicks = 0;
                useStretchBlt = false;
            }
            bool doStretch = canTryStretch && (benchStep >= 6 ? useStretchBlt : (benchStep % 2 == 1));
            int capW = doStretch ? targetW : w;
            int capH = doStretch ? targetH : h;
            long tStart = 0;
            if (canTryStretch && benchStep < 6)
            {
                tStart = System.Diagnostics.Stopwatch.GetTimestamp();
            }

            IntPtr releaseTarget = IntPtr.Zero;
            IntPtr srcDc = GetDC(IntPtr.Zero);
            bool usedWindowDc = false;
            if (srcDc == IntPtr.Zero)
            {
                releaseTarget = GetDesktopWindow();
                srcDc = GetWindowDC(releaseTarget);
                usedWindowDc = true;
            }
            if (srcDc == IntPtr.Zero)
            {
                CleanupGdi();
                Unhealthy = true;
                ResError = "GetDC/GetWindowDC returned 0: " + Marshal.GetLastWin32Error();
                return false;
            }
            bool bltOk = false;
            try
            {
                if (!EnsureDib(srcDc, capW, capH))
                {
                    CleanupGdi();
                    Unhealthy = true;
                    ResError = "CreateDIBSection failed";
                    return false;
                }
                if (doStretch)
                {
                    SetStretchBltMode(memDc, 3);
                    bltOk = StretchBlt(memDc, 0, 0, targetW, targetH, srcDc, sx, sy, w, h, 0x00CC0020);
                    if (!bltOk)
                    {
                        doStretch = false;
                        capW = w;
                        capH = h;
                        useStretchBlt = false;
                        benchStep = 6;
                        if (!EnsureDib(srcDc, w, h))
                        {
                            CleanupGdi();
                            Unhealthy = true;
                            ResError = "CreateDIBSection fallback failed";
                            return false;
                        }
                        bltOk = BitBlt(memDc, 0, 0, w, h, srcDc, sx, sy, 0x00CC0020);
                    }
                }
                else if (preferPlainSrcCopy)
                {
                    bltOk = BitBlt(memDc, 0, 0, w, h, srcDc, sx, sy, 0x00CC0020);
                    if (!bltOk)
                    {
                        bltOk = BitBlt(memDc, 0, 0, w, h, srcDc, sx, sy, 0x40CC0020);
                        if (bltOk) preferPlainSrcCopy = false;
                    }
                    else if (consecutiveAllBlack < 3)
                    {
                        GdiFlush();
                        if (IsSampleAllBlack(w, h))
                        {
                            consecutiveAllBlack++;
                            bool capOk = BitBlt(memDc, 0, 0, w, h, srcDc, sx, sy, 0x40CC0020);
                            if (capOk)
                            {
                                GdiFlush();
                                if (!IsSampleAllBlack(w, h))
                                {
                                    if (consecutiveAllBlack >= 3)
                                    {
                                        preferPlainSrcCopy = false;
                                    }
                                }
                                else
                                {
                                    consecutiveAllBlack = 0;
                                }
                            }
                        }
                        else
                        {
                            consecutiveAllBlack = 0;
                        }
                    }
                }
                else
                {
                    bltOk = BitBlt(memDc, 0, 0, w, h, srcDc, sx, sy, 0x40CC0020);
                    if (!bltOk)
                    {
                        bltOk = BitBlt(memDc, 0, 0, w, h, srcDc, sx, sy, 0x00CC0020);
                    }
                }
            }
            finally
            {
                ReleaseDC(releaseTarget, srcDc);
            }

            if (!bltOk && !usedWindowDc)
            {
                IntPtr deskHwnd = GetDesktopWindow();
                IntPtr winDc = GetWindowDC(deskHwnd);
                if (winDc != IntPtr.Zero)
                {
                    try
                    {
                        bool winOk = BitBlt(memDc, 0, 0, w, h, winDc, sx, sy, 0x00CC0020);
                        if (!winOk) winOk = BitBlt(memDc, 0, 0, w, h, winDc, sx, sy, 0x40CC0020);
                        if (winOk) bltOk = true;
                    }
                    finally
                    {
                        ReleaseDC(deskHwnd, winDc);
                    }
                }
            }

            if (!bltOk)
            {
                CleanupGdi();
                Unhealthy = true;
                ResError = "BitBlt failed: " + Marshal.GetLastWin32Error();
                return false;
            }

            try
            {
                CURSORINFO ci = new CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                bool hasCurInfo = GetCursorInfo(ref ci) && (ci.flags & 1) != 0 && ci.hCursor != IntPtr.Zero;
                POINT fallbackPt;
                if (!hasCurInfo)
                {
                    if (!GetCursorPos(out fallbackPt))
                    {
                        fallbackPt.X = sx;
                        fallbackPt.Y = sy;
                    }
                }
                else
                {
                    fallbackPt = ci.ptScreenPos;
                }
                int relX = doStretch ? (int)(((long)(fallbackPt.X - sx) * targetW) / w) : (fallbackPt.X - sx);
                int relY = doStretch ? (int)(((long)(fallbackPt.Y - sy) * targetH) / h) : (fallbackPt.Y - sy);
                if (relX >= -32 && relY >= -32 && relX < capW + 32 && relY < capH + 32)
                {
                    bool drewNative = false;
                    if (hasCurInfo)
                    {
                        int hotX = cachedCursorHotX;
                        int hotY = cachedCursorHotY;
                        if (ci.hCursor != cachedCursorHandle)
                        {
                            IntPtr hCopy = CopyIcon(ci.hCursor);
                            if (hCopy != IntPtr.Zero)
                            {
                                try
                                {
                                    ICONINFO ii;
                                    if (GetIconInfo(hCopy, out ii))
                                    {
                                        hotX = ii.xHotspot;
                                        hotY = ii.yHotspot;
                                        if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                                        if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
                                    }
                                    cachedCursorHandle = ci.hCursor;
                                    cachedCursorHotX = hotX;
                                    cachedCursorHotY = hotY;
                                }
                                finally
                                {
                                    DestroyIcon(hCopy);
                                }
                            }
                        }
                        drewNative = DrawIconEx(memDc, relX - hotX, relY - hotY, ci.hCursor, 0, 0, 0, IntPtr.Zero, 0x0003);
                    }
                    if (!drewNative && relX >= 0 && relY >= 0 && relX < capW && relY < capH)
                    {
                        IntPtr hArrow = LoadCursor(IntPtr.Zero, new IntPtr(32512));
                        if (hArrow != IntPtr.Zero)
                        {
                            DrawIconEx(memDc, relX, relY, hArrow, 0, 0, 0, IntPtr.Zero, 0x0003);
                        }
                    }
                }
            }
            catch { }

            GdiFlush();

            int outCount = targetW * targetH;
            if (ResPixels == null || ResPixels.Length != outCount)
            {
                ResPixels = new int[outCount];
            }
            ResWidth = targetW;
            ResHeight = targetH;

            int* pSrcBase = (int*)dibBits.ToPointer();
            fixed (int* pDstBase = ResPixels)
            {
                if (capW == targetW && capH == targetH)
                {
                    CopyRowWords(pSrcBase, pDstBase, outCount);
                }
                else
                {
                    if (xMap == null || xMap.Length != targetW || mapSrcW != w || mapDstW != targetW)
                    {
                        xMap = new int[targetW];
                        for (int dx = 0; dx < targetW; dx++)
                        {
                            int mapped = (int)(((long)dx * (long)w) / targetW);
                            if (mapped >= w) mapped = w - 1;
                            xMap[dx] = mapped;
                        }
                        mapSrcW = w;
                        mapDstW = targetW;
                    }
                    if (yMap == null || yMap.Length != targetH || mapSrcH != h || mapDstH != targetH)
                    {
                        yMap = new int[targetH];
                        for (int dy = 0; dy < targetH; dy++)
                        {
                            int mapped = (int)(((long)dy * (long)h) / targetH);
                            if (mapped >= h) mapped = h - 1;
                            yMap[dy] = mapped;
                        }
                        mapSrcH = h;
                        mapDstH = targetH;
                    }

                    bool use2xBox = (w >= targetW + (targetW >> 1)) && (h >= targetH + (targetH >> 1));
                    int maxSrcX = w - 1;
                    int maxSrcY = h - 1;
                    fixed (int* pXMap = xMap)
                    fixed (int* pYMap = yMap)
                    {
                        if (use2xBox)
                        {
                            for (int dy = 0; dy < targetH; dy++)
                            {
                                int sy0 = pYMap[dy];
                                int sy1 = sy0 < maxSrcY ? sy0 + 1 : sy0;
                                int* srcRow0 = pSrcBase + sy0 * w;
                                int* srcRow1 = pSrcBase + sy1 * w;
                                int* dstRow = pDstBase + dy * targetW;
                                for (int dx = 0; dx < targetW; dx++)
                                {
                                    int sx0 = pXMap[dx];
                                    int sx1 = sx0 < maxSrcX ? sx0 + 1 : sx0;
                                    int p00 = srcRow0[sx0];
                                    int p01 = srcRow0[sx1];
                                    int p10 = srcRow1[sx0];
                                    int p11 = srcRow1[sx1];
                                    int h0 = (((p00 ^ p01) & 0xFEFEFE) >> 1) + (p00 & p01);
                                    int h1 = (((p10 ^ p11) & 0xFEFEFE) >> 1) + (p10 & p11);
                                    dstRow[dx] = (((h0 ^ h1) & 0xFEFEFE) >> 1) + (h0 & h1);
                                }
                            }
                        }
                        else
                        {
                            for (int dy = 0; dy < targetH; dy++)
                            {
                                int* srcRow = pSrcBase + pYMap[dy] * w;
                                int* dstRow = pDstBase + dy * targetW;
                                for (int dx = 0; dx < targetW; dx++)
                                {
                                    int sx0 = pXMap[dx];
                                    int sx1 = sx0 < maxSrcX ? sx0 + 1 : sx0;
                                    int a = srcRow[sx0];
                                    int b = srcRow[sx1];
                                    dstRow[dx] = (((a ^ b) & 0xFEFEFE) >> 1) + (a & b);
                                }
                            }
                        }
                    }
                }
            }
            if (canTryStretch && benchStep < 6)
            {
                long elapsedTicks = System.Diagnostics.Stopwatch.GetTimestamp() - tStart;
                if (doStretch) benchStretchTicks += elapsedTicks;
                else benchBitBltTicks += elapsedTicks;
                benchStep++;
                if (benchStep == 6)
                {
                    useStretchBlt = benchStretchTicks < benchBitBltTicks;
                    double freqMs = (double)System.Diagnostics.Stopwatch.Frequency / 1000.0;
                    double bMs = benchBitBltTicks / Math.Max(1.0, freqMs * 3.0);
                    double sMs = benchStretchTicks / Math.Max(1.0, freqMs * 3.0);
                    Console.Error.WriteLine("bench bitblt=" + bMs.ToString("0.0", CultureInfo.InvariantCulture) + "ms stretch=" + sMs.ToString("0.0", CultureInfo.InvariantCulture) + "ms picked=" + (useStretchBlt ? "stretch" : "bitblt"));
                }
            }
            return true;
        }

        private void WorkerLoop()
        {
            try
            {
                while (!stopping)
                {
                    reqEv.WaitOne();
                    if (stopping) break;
                    ResOk = false;
                    ResError = null;
                    try
                    {
                        if (reqMode == 1)
                        {
                            ResMonitors = EnumerateMonitorsWin32();
                            ResOk = true;
                        }
                        else if (reqMode == 2)
                        {
                            ResOk = CaptureScreenRegion(reqX, reqY, reqW, reqH, reqTargetW, reqTargetH, reqShowCursor);
                        }
                    }
                    catch (Exception ex)
                    {
                        ResOk = false;
                        ResError = ex.Message;
                    }
                    doneEv.Set();
                    if (Unhealthy) break;
                }
            }
            finally
            {
                CleanupGdi();
            }
        }

        public bool RunMonitors(out MonEntry[] mons)
        {
            reqMode = 1;
            reqEv.Set();
            if (!doneEv.WaitOne(3500))
            {
                Unhealthy = true;
                mons = null;
                return false;
            }
            mons = ResMonitors;
            return ResOk && mons != null && mons.Length > 0;
        }

        public bool RunCapture(int sx, int sy, int w, int h, int targetW, int targetH, bool showCursor)
        {
            reqMode = 2;
            reqX = sx;
            reqY = sy;
            reqW = w;
            reqH = h;
            reqTargetW = targetW;
            reqTargetH = targetH;
            reqShowCursor = showCursor;
            reqEv.Set();
            if (!doneEv.WaitOne(3500))
            {
                Unhealthy = true;
                ResError = "Win32 capture worker timeout";
                return false;
            }
            return ResOk;
        }

        public void Dispose()
        {
            stopping = true;
            try { reqEv.Set(); } catch { }
        }
    }

    private static Win32CaptureWorker capWorker = null;
    private static DxgiDuplicator dxgiDup = null;
    private static int[] dxgiOutPixels = null;
    private static int dxgiRetryAfterTick = 0;
    private static bool dxgiPermanentlyDisabled = false;
    private static string activeCapMode = "";
    private static string lastGdiReason = "";
    private static int lastCapMsEmitTick = 0;
    private static bool forceGdiEnv = (Environment.GetEnvironmentVariable("VDESK_FORCE_GDI") == "1");
    private static int[] cropPixels = null;
    private static int[] prevPixels = null;
    private static int prevW = 0;
    private static int prevH = 0;
    private static bool prevValid = false;
    private static bool deferredDirtyPending = false;
    private static byte[] tileDirty = null;
    private static byte[] tileVisited = null;
    private static int[] tileQueue = null;
    private static int[] rectXArr = new int[16];
    private static int[] rectYArr = new int[16];
    private static int[] rectWArr = new int[16];
    private static int[] rectHArr = new int[16];
    private static byte[] multiPktBuf = new byte[524288];
    private static MemoryStream cachedMs = new MemoryStream(524288);
    private static byte[] txPacketBuf = new byte[524288];
    private static readonly byte[] zeroHeader = new byte[] { 0, 0, 0, 0 };
    private static EncoderParameters cachedEncParams = null;
    private static EncoderParameter cachedQualityParam = null;
    private static int cachedQualityVal = -1;
    private static MonEntry[] cachedScreens = null;
    private static int lastScreenScanTick = 0;
    private static int lastMon = -1;
    private static int lastQuality = -1;
    private static int lastScalePct = -1;

    private static void ReportCaptureMode(string mode, string reason)
    {
        string r = reason ?? "";
        if (activeCapMode == mode && lastGdiReason == r) return;
        activeCapMode = mode;
        lastGdiReason = r;
        if (mode == "dxgi")
        {
            Console.Error.WriteLine("MODE:dxgi");
        }
        else
        {
            Console.Error.WriteLine("MODE:gdi reason=" + (r.Length > 0 ? r : "fallback"));
        }
        Console.Error.Flush();
    }

    private static void ReportCaptureMs(long startTicks)
    {
        int now = Environment.TickCount;
        if (unchecked((uint)(now - lastCapMsEmitTick)) < 450u) return;
        lastCapMsEmitTick = now;
        double ms = ((double)(System.Diagnostics.Stopwatch.GetTimestamp() - startTicks) * 1000.0) / Math.Max(1.0, (double)System.Diagnostics.Stopwatch.Frequency);
        Console.Error.WriteLine("CAPMS:" + Math.Round(ms, 1).ToString("0.0", CultureInfo.InvariantCulture));
        Console.Error.Flush();
    }

    private static Win32CaptureWorker GetWorker()
    {
        if (capWorker == null || capWorker.Unhealthy)
        {
            if (capWorker != null) capWorker.Dispose();
            capWorker = new Win32CaptureWorker();
            prevValid = false;
            deferredDirtyPending = false;
        }
        return capWorker;
    }

    private static MonEntry[] GetCachedScreens()
    {
        int now = Environment.TickCount;
        if (cachedScreens == null || cachedScreens.Length == 0 || unchecked((uint)(now - lastScreenScanTick)) > 1500u)
        {
            MonEntry[] mons = null;
            for (int attempt = 0; attempt < 2; attempt++)
            {
                Win32CaptureWorker w = GetWorker();
                if (w.RunMonitors(out mons) && mons != null && mons.Length > 0)
                {
                    break;
                }
                if (w.Unhealthy) continue;
            }
            if (mons == null || mons.Length == 0)
            {
                MonEntry fb = new MonEntry();
                fb.X = 0;
                fb.Y = 0;
                fb.Width = Math.Max(640, GetSystemMetrics(0));
                fb.Height = Math.Max(480, GetSystemMetrics(1));
                fb.Primary = true;
                fb.DeviceName = "DISPLAY1";
                mons = new MonEntry[] { fb };
            }
            cachedScreens = mons;
            lastScreenScanTick = now;
        }
        return cachedScreens;
    }

    private static string EscapeJson(string s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        return s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");
    }

    private static void PrintMonitorsJson()
    {
        MonEntry[] screens = GetCachedScreens();
        StringBuilder sb = new StringBuilder();
        sb.Append("[");
        for (int i = 0; i < screens.Length; i++)
        {
            if (i > 0) sb.Append(",");
            sb.Append("{\\"index\\":");
            sb.Append(i);
            sb.Append(",\\"name\\":\\"");
            sb.Append(EscapeJson(screens[i].DeviceName));
            sb.Append("\\",\\"width\\":");
            sb.Append(screens[i].Width);
            sb.Append(",\\"height\\":");
            sb.Append(screens[i].Height);
            sb.Append(",\\"primary\\":");
            sb.Append(screens[i].Primary ? "true" : "false");
            sb.Append("}");
        }
        sb.Append("]");
        Console.Out.WriteLine(sb.ToString());
        Console.Out.Flush();
    }

    private static ImageCodecInfo FindJpegCodec()
    {
        foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders())
        {
            if (codec.MimeType == "image/jpeg") return codec;
        }
        return null;
    }

    private static void EncodeJpegToStream(Bitmap bmp, int quality, ImageCodecInfo jpegCodec)
    {
        cachedMs.Position = 0;
        cachedMs.SetLength(0);
        if (jpegCodec != null)
        {
            if (cachedEncParams == null || cachedQualityVal != quality)
            {
                if (cachedEncParams != null) cachedEncParams.Dispose();
                cachedQualityParam = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                cachedEncParams = new EncoderParameters(1);
                cachedEncParams.Param[0] = cachedQualityParam;
                cachedQualityVal = quality;
            }
            bmp.Save(cachedMs, jpegCodec, cachedEncParams);
        }
        else
        {
            bmp.Save(cachedMs, ImageFormat.Jpeg);
        }
    }

    private static void WriteInt32LE(Stream s, int v)
    {
        s.WriteByte((byte)(v & 0xFF));
        s.WriteByte((byte)((v >> 8) & 0xFF));
        s.WriteByte((byte)((v >> 16) & 0xFF));
        s.WriteByte((byte)((v >> 24) & 0xFF));
    }

    private static unsafe void CopyRowWords(int* src, int* dst, int count)
    {
        int longs = count >> 1;
        long* lSrc = (long*)src;
        long* lDst = (long*)dst;
        for (int i = 0; i < longs; i++) lDst[i] = lSrc[i];
        if ((count & 1) != 0) dst[count - 1] = src[count - 1];
    }

    private static int lastShowCursorFlag = -1;

    private static void ReportCursorMode(bool hidden)
    {
        int flag = hidden ? 1 : 0;
        if (lastShowCursorFlag == flag) return;
        lastShowCursorFlag = flag;
        Console.Error.WriteLine(hidden ? "CURSOR:hidden" : "CURSOR:embedded");
        Console.Error.Flush();
    }

    private static unsafe void CaptureAndWriteFrame(Stream stdout, int monIdx, double scale, int quality, bool forceKeyFrame, bool allowDirty, bool showCursor, ImageCodecInfo jpegCodec)
    {
        int desiredHidden = showCursor ? 0 : 1;
        if (lastShowCursorFlag != -1 && lastShowCursorFlag != desiredHidden)
        {
            prevValid = false;
            forceKeyFrame = true;
        }
        ReportCursorMode(!showCursor);
        MonEntry[] screens = GetCachedScreens();
        if (screens == null || screens.Length == 0)
        {
            WriteInt32LE(stdout, -1);
            stdout.Flush();
            return;
        }
        if (monIdx < 0 || monIdx >= screens.Length) monIdx = 0;
        MonEntry mon = screens[monIdx];
        if (mon.Width <= 0 || mon.Height <= 0)
        {
            WriteInt32LE(stdout, -1);
            stdout.Flush();
            return;
        }

        int scalePct = (int)Math.Round(scale * 100.0);
        int targetW = scale >= 0.99 ? mon.Width : Math.Max(480, (int)Math.Round(mon.Width * scale));
        int targetH = scale >= 0.99 ? mon.Height : Math.Max(270, (int)Math.Round(mon.Height * scale));

        long capStartTicks = System.Diagnostics.Stopwatch.GetTimestamp();
        int[] curPixels = null;
        int fw = targetW;
        int fh = targetH;
        bool usedDxgi = false;
        bool dxgiFull = false;
        int dxgiRectCount = 0;
        int[] dxgiRX = null;
        int[] dxgiRY = null;
        int[] dxgiRW = null;
        int[] dxgiRH = null;
        bool needForceKfAfterRecovery = false;

        if (!dxgiPermanentlyDisabled)
        {
            if (forceGdiEnv)
            {
                dxgiPermanentlyDisabled = true;
                ReportCaptureMode("gdi", "forced_by_env");
            }
            else if (GetSystemMetrics(0x1000) != 0)
            {
                dxgiPermanentlyDisabled = true;
                ReportCaptureMode("gdi", "rdp_session");
            }
        }

        int nowTick = Environment.TickCount;
        bool canTryDxgi = !dxgiPermanentlyDisabled && (dxgiRetryAfterTick == 0 || unchecked(nowTick - dxgiRetryAfterTick) >= 0);
        if (canTryDxgi)
        {
            if (dxgiDup == null || !dxgiDup.MatchesMonitor(mon.X, mon.Y, mon.Width, mon.Height))
            {
                if (dxgiDup == null) dxgiDup = new DxgiDuplicator();
                string initReason;
                if (dxgiDup.Init(mon.X, mon.Y, mon.Width, mon.Height, out initReason))
                {
                    dxgiRetryAfterTick = 0;
                    if (activeCapMode != "dxgi")
                    {
                        needForceKfAfterRecovery = true;
                        prevValid = false;
                    }
                    ReportCaptureMode("dxgi", "");
                }
                else
                {
                    int backoffMs = (initReason == "dxgi_access_denied" || initReason == "dxgi_session_disconnected") ? 5000 : 30000;
                    dxgiRetryAfterTick = nowTick + backoffMs;
                    if (dxgiRetryAfterTick == 0) dxgiRetryAfterTick = 1;
                    prevValid = false;
                    ReportCaptureMode("gdi", initReason ?? "dxgi_init_failed");
                }
            }

            if (dxgiDup != null && dxgiDup.Initialized && dxgiDup.MatchesMonitor(mon.X, mon.Y, mon.Width, mon.Height))
            {
                bool forceFullDxgi = forceKeyFrame || needForceKfAfterRecovery || lastMon != monIdx || lastScalePct != scalePct;
                string failReason;
                int dStatus = dxgiDup.Acquire(
                    ref dxgiOutPixels,
                    targetW,
                    targetH,
                    forceFullDxgi,
                    showCursor,
                    out dxgiRectCount,
                    out dxgiRX,
                    out dxgiRY,
                    out dxgiRW,
                    out dxgiRH,
                    out dxgiFull,
                    out failReason
                );
                if (dStatus == 1)
                {
                    // Unchanged screen — zero CPU pixel copy, zero JPEG encode
                    lastMon = monIdx;
                    lastQuality = quality;
                    lastScalePct = scalePct;
                    deferredDirtyPending = false;
                    ReportCaptureMs(capStartTicks);
                    stdout.Write(zeroHeader, 0, 4);
                    stdout.Flush();
                    return;
                }
                if (dStatus == 0 && dxgiOutPixels != null)
                {
                    curPixels = dxgiOutPixels;
                    usedDxgi = true;
                    ReportCaptureMs(capStartTicks);
                }
                else if (dStatus == 2)
                {
                    dxgiDup.Dispose();
                    int backoffMs = (failReason == "dxgi_access_lost" || failReason == "dxgi_invalid_call" || failReason == "dxgi_session_disconnected") ? 5000 : 20000;
                    dxgiRetryAfterTick = Environment.TickCount + backoffMs;
                    if (dxgiRetryAfterTick == 0) dxgiRetryAfterTick = 1;
                    prevValid = false;
                    ReportCaptureMode("gdi", failReason ?? "dxgi_lost");
                }
                // dStatus == 3: first DXGI frame timed out -> fall through to GDI once without tearing down DXGI
            }
        }

        if (!usedDxgi)
        {
            if (activeCapMode != "dxgi" && activeCapMode != "gdi")
            {
                ReportCaptureMode("gdi", "fallback");
            }
            Win32CaptureWorker worker = null;
            bool capOk = false;
            for (int attempt = 0; attempt < 2; attempt++)
            {
                worker = GetWorker();
                if (worker.RunCapture(mon.X, mon.Y, mon.Width, mon.Height, targetW, targetH, showCursor))
                {
                    capOk = true;
                    break;
                }
            }
            if (!capOk || worker == null || worker.ResPixels == null || worker.ResWidth <= 0 || worker.ResHeight <= 0)
            {
                if (worker != null && !string.IsNullOrEmpty(worker.ResError))
                {
                    Console.Error.WriteLine(worker.ResError);
                }
                WriteInt32LE(stdout, -1);
                stdout.Flush();
                return;
            }
            curPixels = worker.ResPixels;
            fw = worker.ResWidth;
            fh = worker.ResHeight;
            ReportCaptureMs(capStartTicks);
        }

        int pixelCount = fw * fh;
        if (prevPixels == null || prevPixels.Length != pixelCount)
        {
            prevPixels = new int[pixelCount];
            prevValid = false;
        }

        // Fast path: DXGI already provided native dirty/move rects — skip 64x64 full-screen pixel diff scan!
        if (usedDxgi && allowDirty && !forceKeyFrame && !needForceKfAfterRecovery && !dxgiFull && dxgiRectCount > 0 && lastMon == monIdx && lastScalePct == scalePct)
        {
            fixed (int* pCurFast = curPixels)
            fixed (int* pPrevFast = prevPixels)
            {
                int multiOffF = 16;
                for (int i = 0; i < dxgiRectCount; i++)
                {
                    int rx = dxgiRX[i];
                    int ry = dxgiRY[i];
                    int rw = dxgiRW[i];
                    int rh = dxgiRH[i];
                    if (rx < 0 || ry < 0 || rx + rw > fw || ry + rh > fh || rw <= 0 || rh <= 0) continue;

                    int cropCount = rw * rh;
                    if (cropPixels == null || cropPixels.Length < cropCount)
                    {
                        cropPixels = new int[Math.Max(cropCount, 65536)];
                    }
                    GCHandle cropPin = default(GCHandle);
                    try
                    {
                        cropPin = GCHandle.Alloc(cropPixels, GCHandleType.Pinned);
                        int* cropBase = (int*)cropPin.AddrOfPinnedObject().ToPointer();
                        for (int yy = 0; yy < rh; yy++)
                        {
                            int* srcPtr = pCurFast + (ry + yy) * fw + rx;
                            int* prevPtr = pPrevFast + (ry + yy) * fw + rx;
                            int* cropPtr = cropBase + yy * rw;
                            CopyRowWords(srcPtr, prevPtr, rw);
                            CopyRowWords(srcPtr, cropPtr, rw);
                        }
                        int patchAreaPct = (int)(((long)rw * (long)rh * 100L) / Math.Max(1L, (long)fw * (long)fh));
                        int patchQ = patchAreaPct <= 10 ? Math.Min(82, quality + 18) : (patchAreaPct >= 35 ? Math.Max(32, quality - 14) : quality);
                        using (Bitmap cropBmp = new Bitmap(rw, rh, rw * 4, PixelFormat.Format32bppRgb, cropPin.AddrOfPinnedObject()))
                        {
                            EncodeJpegToStream(cropBmp, patchQ, jpegCodec);
                        }
                    }
                    finally
                    {
                        if (cropPin.IsAllocated) cropPin.Free();
                    }

                    byte[] jbuf = cachedMs.GetBuffer();
                    int jlen = (int)cachedMs.Length;

                    if (dxgiRectCount == 1)
                    {
                        int totalPkt = 28 + jlen;
                        if (txPacketBuf.Length < totalPkt)
                        {
                            txPacketBuf = new byte[Math.Max(totalPkt, txPacketBuf.Length * 2)];
                        }
                        WriteBufInt32LE(txPacketBuf, 0, jlen);
                        WriteBufInt32LE(txPacketBuf, 4, fw);
                        WriteBufInt32LE(txPacketBuf, 8, fh);
                        WriteBufInt32LE(txPacketBuf, 12, rx);
                        WriteBufInt32LE(txPacketBuf, 16, ry);
                        WriteBufInt32LE(txPacketBuf, 20, rw);
                        WriteBufInt32LE(txPacketBuf, 24, rh);
                        Buffer.BlockCopy(jbuf, 0, txPacketBuf, 28, jlen);
                        lastMon = monIdx;
                        lastQuality = quality;
                        lastScalePct = scalePct;
                        deferredDirtyPending = false;
                        stdout.Write(txPacketBuf, 0, totalPkt);
                        stdout.Flush();
                        return;
                    }

                    int needed = multiOffF + 20 + jlen;
                    if (multiPktBuf.Length < needed)
                    {
                        byte[] grown = new byte[Math.Max(needed, multiPktBuf.Length * 2)];
                        Buffer.BlockCopy(multiPktBuf, 0, grown, 0, multiOffF);
                        multiPktBuf = grown;
                    }
                    WriteBufInt32LE(multiPktBuf, multiOffF, jlen);
                    WriteBufInt32LE(multiPktBuf, multiOffF + 4, rx);
                    WriteBufInt32LE(multiPktBuf, multiOffF + 8, ry);
                    WriteBufInt32LE(multiPktBuf, multiOffF + 12, rw);
                    WriteBufInt32LE(multiPktBuf, multiOffF + 16, rh);
                    Buffer.BlockCopy(jbuf, 0, multiPktBuf, multiOffF + 20, jlen);
                    multiOffF += 20 + jlen;
                }

                WriteBufInt32LE(multiPktBuf, 0, -2);
                WriteBufInt32LE(multiPktBuf, 4, dxgiRectCount);
                WriteBufInt32LE(multiPktBuf, 8, fw);
                WriteBufInt32LE(multiPktBuf, 12, fh);
                lastMon = monIdx;
                lastQuality = quality;
                lastScalePct = scalePct;
                deferredDirtyPending = false;
                stdout.Write(multiPktBuf, 0, multiOffF);
                stdout.Flush();
                return;
            }
        }

        const int TILE = 64;
        const int MAX_RECTS = 12;
        int gridW = (fw + TILE - 1) / TILE;
        int gridH = (fh + TILE - 1) / TILE;
        int totalTiles = gridW * gridH;
        if (tileDirty == null || tileDirty.Length < totalTiles)
        {
            tileDirty = new byte[totalTiles];
            tileVisited = new byte[totalTiles];
            tileQueue = new int[totalTiles];
        }

        int rectCount = 0;
        bool needFull = forceKeyFrame || needForceKfAfterRecovery || (usedDxgi && dxgiFull) || !prevValid || prevW != fw || prevH != fh || lastMon != monIdx || lastScalePct != scalePct;
        bool fallbackToFull = needFull;

        fixed (int* pCurBase = curPixels)
        fixed (int* pPrevBase = prevPixels)
        {
            if (needFull)
            {
                CopyRowWords(pCurBase, pPrevBase, pixelCount);
                prevW = fw;
                prevH = fh;
                prevValid = true;
            }
            else
            {
                int dirtyCount = 0;
                for (int ty = 0; ty < gridH; ty++)
                {
                    int yStart = ty * TILE;
                    int yEnd = yStart + TILE;
                    if (yEnd > fh) yEnd = fh;
                    int rowTileBase = ty * gridW;

                    for (int tx = 0; tx < gridW; tx++)
                    {
                        int xStart = tx * TILE;
                        int xEnd = xStart + TILE;
                        if (xEnd > fw) xEnd = fw;
                        int tileW = xEnd - xStart;
                        int longs = tileW >> 1;
                        bool hasOdd = (tileW & 1) != 0;
                        bool changed = false;

                        for (int y = yStart; y < yEnd; y++)
                        {
                            int* rCur = pCurBase + y * fw + xStart;
                            int* rPrev = pPrevBase + y * fw + xStart;
                            long* lCur = (long*)rCur;
                            long* lPrev = (long*)rPrev;
                            for (int k = 0; k < longs; k++)
                            {
                                if (lCur[k] != lPrev[k]) { changed = true; break; }
                            }
                            if (!changed && hasOdd && rCur[tileW - 1] != rPrev[tileW - 1])
                            {
                                changed = true;
                            }
                            if (changed) break;
                        }

                        byte flag = changed ? (byte)1 : (byte)0;
                        tileDirty[rowTileBase + tx] = flag;
                        tileVisited[rowTileBase + tx] = 0;
                        if (changed) dirtyCount++;
                    }
                }

                if (dirtyCount == 0)
                {
                    lastMon = monIdx;
                    lastQuality = quality;
                    lastScalePct = scalePct;
                    deferredDirtyPending = false;
                    stdout.Write(zeroHeader, 0, 4);
                    stdout.Flush();
                    return;
                }

                if (!allowDirty || dirtyCount * 100 >= totalTiles * 58)
                {
                    fallbackToFull = true;
                    for (int t = 0; t < totalTiles; t++)
                    {
                        if (tileDirty[t] == 0) continue;
                        int tx = t % gridW;
                        int ty = t / gridW;
                        int xStart = tx * TILE;
                        int xEnd = Math.Min(fw, xStart + TILE);
                        int yStart = ty * TILE;
                        int yEnd = Math.Min(fh, yStart + TILE);
                        int tw = xEnd - xStart;
                        for (int y = yStart; y < yEnd; y++)
                        {
                            CopyRowWords(pCurBase + y * fw + xStart, pPrevBase + y * fw + xStart, tw);
                        }
                    }
                }
                else
                {
                    long totalArea = 0;
                    for (int t = 0; t < totalTiles; t++)
                    {
                        if (tileDirty[t] == 0 || tileVisited[t] != 0) continue;
                        int qHead = 0;
                        int qTail = 0;
                        tileQueue[qTail++] = t;
                        tileVisited[t] = 1;
                        int minTx = t % gridW;
                        int maxTx = minTx;
                        int minTy = t / gridW;
                        int maxTy = minTy;

                        while (qHead < qTail)
                        {
                            int cur = tileQueue[qHead++];
                            int cx = cur % gridW;
                            int cy = cur / gridW;
                            if (cx < minTx) minTx = cx;
                            if (cx > maxTx) maxTx = cx;
                            if (cy < minTy) minTy = cy;
                            if (cy > maxTy) maxTy = cy;

                            for (int dy = -1; dy <= 1; dy++)
                            {
                                int ny = cy + dy;
                                if (ny < 0 || ny >= gridH) continue;
                                int nRow = ny * gridW;
                                for (int dx = -1; dx <= 1; dx++)
                                {
                                    if (dx == 0 && dy == 0) continue;
                                    int nx = cx + dx;
                                    if (nx < 0 || nx >= gridW) continue;
                                    int ni = nRow + nx;
                                    if (tileDirty[ni] != 0 && tileVisited[ni] == 0)
                                    {
                                        tileVisited[ni] = 1;
                                        tileQueue[qTail++] = ni;
                                    }
                                }
                            }
                        }

                        if (rectCount >= MAX_RECTS)
                        {
                            fallbackToFull = true;
                            break;
                        }

                        int rx = Math.Max(0, minTx * TILE - 8);
                        int ry = Math.Max(0, minTy * TILE - 8);
                        rx = (rx / 8) * 8;
                        ry = (ry / 8) * 8;
                        int x2 = Math.Min(fw, (((maxTx + 1) * TILE + 8 + 7) / 8) * 8);
                        int y2 = Math.Min(fh, (((maxTy + 1) * TILE + 8 + 7) / 8) * 8);
                        int rw = Math.Max(1, x2 - rx);
                        int rh = Math.Max(1, y2 - ry);

                        rectXArr[rectCount] = rx;
                        rectYArr[rectCount] = ry;
                        rectWArr[rectCount] = rw;
                        rectHArr[rectCount] = rh;
                        rectCount++;
                        totalArea += (long)rw * (long)rh;
                    }

                    if (!fallbackToFull && totalArea * 100L >= (long)fw * (long)fh * 58L)
                    {
                        fallbackToFull = true;
                    }

                    if (fallbackToFull)
                    {
                        for (int t = 0; t < totalTiles; t++)
                        {
                            if (tileDirty[t] == 0) continue;
                            int tx = t % gridW;
                            int ty = t / gridW;
                            int xStart = tx * TILE;
                            int xEnd = Math.Min(fw, xStart + TILE);
                            int yStart = ty * TILE;
                            int yEnd = Math.Min(fh, yStart + TILE);
                            int tw = xEnd - xStart;
                            for (int y = yStart; y < yEnd; y++)
                            {
                                CopyRowWords(pCurBase + y * fw + xStart, pPrevBase + y * fw + xStart, tw);
                            }
                        }
                    }
                    else
                    {
                        int multiOff = 16;
                        for (int i = 0; i < rectCount; i++)
                        {
                            int rx = rectXArr[i];
                            int ry = rectYArr[i];
                            int rw = rectWArr[i];
                            int rh = rectHArr[i];

                            int cropCount = rw * rh;
                            if (cropPixels == null || cropPixels.Length < cropCount)
                            {
                                cropPixels = new int[Math.Max(cropCount, 65536)];
                            }
                            GCHandle cropPin = default(GCHandle);
                            try
                            {
                                cropPin = GCHandle.Alloc(cropPixels, GCHandleType.Pinned);
                                int* cropBase = (int*)cropPin.AddrOfPinnedObject().ToPointer();
                                for (int yy = 0; yy < rh; yy++)
                                {
                                    int* srcPtr = pCurBase + (ry + yy) * fw + rx;
                                    int* prevPtr = pPrevBase + (ry + yy) * fw + rx;
                                    int* cropPtr = cropBase + yy * rw;
                                    CopyRowWords(srcPtr, prevPtr, rw);
                                    CopyRowWords(srcPtr, cropPtr, rw);
                                }
                                int patchAreaPct = (int)(((long)rw * (long)rh * 100L) / Math.Max(1L, (long)fw * (long)fh));
                                int patchQ = patchAreaPct <= 10 ? Math.Min(82, quality + 18) : (patchAreaPct >= 35 ? Math.Max(32, quality - 14) : quality);
                                using (Bitmap cropBmp = new Bitmap(rw, rh, rw * 4, PixelFormat.Format32bppRgb, cropPin.AddrOfPinnedObject()))
                                {
                                    EncodeJpegToStream(cropBmp, patchQ, jpegCodec);
                                }
                            }
                            finally
                            {
                                if (cropPin.IsAllocated) cropPin.Free();
                            }

                            byte[] jbuf = cachedMs.GetBuffer();
                            int jlen = (int)cachedMs.Length;

                            if (rectCount == 1)
                            {
                                int totalPkt = 28 + jlen;
                                if (txPacketBuf.Length < totalPkt)
                                {
                                    txPacketBuf = new byte[Math.Max(totalPkt, txPacketBuf.Length * 2)];
                                }
                                WriteBufInt32LE(txPacketBuf, 0, jlen);
                                WriteBufInt32LE(txPacketBuf, 4, fw);
                                WriteBufInt32LE(txPacketBuf, 8, fh);
                                WriteBufInt32LE(txPacketBuf, 12, rx);
                                WriteBufInt32LE(txPacketBuf, 16, ry);
                                WriteBufInt32LE(txPacketBuf, 20, rw);
                                WriteBufInt32LE(txPacketBuf, 24, rh);
                                Buffer.BlockCopy(jbuf, 0, txPacketBuf, 28, jlen);
                                lastMon = monIdx;
                                lastQuality = quality;
                                lastScalePct = scalePct;
                                deferredDirtyPending = false;
                                stdout.Write(txPacketBuf, 0, totalPkt);
                                stdout.Flush();
                                return;
                            }

                            int needed = multiOff + 20 + jlen;
                            if (multiPktBuf.Length < needed)
                            {
                                byte[] grown = new byte[Math.Max(needed, multiPktBuf.Length * 2)];
                                Buffer.BlockCopy(multiPktBuf, 0, grown, 0, multiOff);
                                multiPktBuf = grown;
                            }
                            WriteBufInt32LE(multiPktBuf, multiOff, jlen);
                            WriteBufInt32LE(multiPktBuf, multiOff + 4, rx);
                            WriteBufInt32LE(multiPktBuf, multiOff + 8, ry);
                            WriteBufInt32LE(multiPktBuf, multiOff + 12, rw);
                            WriteBufInt32LE(multiPktBuf, multiOff + 16, rh);
                            Buffer.BlockCopy(jbuf, 0, multiPktBuf, multiOff + 20, jlen);
                            multiOff += 20 + jlen;
                        }

                        WriteBufInt32LE(multiPktBuf, 0, -2);
                        WriteBufInt32LE(multiPktBuf, 4, rectCount);
                        WriteBufInt32LE(multiPktBuf, 8, fw);
                        WriteBufInt32LE(multiPktBuf, 12, fh);
                        lastMon = monIdx;
                        lastQuality = quality;
                        lastScalePct = scalePct;
                        deferredDirtyPending = false;
                        stdout.Write(multiPktBuf, 0, multiOff);
                        stdout.Flush();
                        return;
                    }
                }
            }
        }

        lastMon = monIdx;
        lastQuality = quality;
        lastScalePct = scalePct;
        deferredDirtyPending = false;

        GCHandle pinHandle = default(GCHandle);
        try
        {
            pinHandle = GCHandle.Alloc(curPixels, GCHandleType.Pinned);
            IntPtr curScan0 = pinHandle.AddrOfPinnedObject();
            using (Bitmap fullBmp = new Bitmap(fw, fh, fw * 4, PixelFormat.Format32bppRgb, curScan0))
            {
                int fullQ = forceKeyFrame ? quality : Math.Max(34, quality - 12);
                EncodeJpegToStream(fullBmp, fullQ, jpegCodec);
            }
        }
        finally
        {
            if (pinHandle.IsAllocated) pinHandle.Free();
        }

        byte[] buf = cachedMs.GetBuffer();
        int len = (int)cachedMs.Length;
        int singlePkt = 28 + len;
        if (txPacketBuf.Length < singlePkt)
        {
            txPacketBuf = new byte[Math.Max(singlePkt, txPacketBuf.Length * 2)];
        }
        WriteBufInt32LE(txPacketBuf, 0, len);
        WriteBufInt32LE(txPacketBuf, 4, fw);
        WriteBufInt32LE(txPacketBuf, 8, fh);
        WriteBufInt32LE(txPacketBuf, 12, 0);
        WriteBufInt32LE(txPacketBuf, 16, 0);
        WriteBufInt32LE(txPacketBuf, 20, fw);
        WriteBufInt32LE(txPacketBuf, 24, fh);
        Buffer.BlockCopy(buf, 0, txPacketBuf, 28, len);
        stdout.Write(txPacketBuf, 0, singlePkt);
        stdout.Flush();
    }

    private static void WriteBufInt32LE(byte[] dst, int off, int v)
    {
        dst[off] = (byte)(v & 0xFF);
        dst[off + 1] = (byte)((v >> 8) & 0xFF);
        dst[off + 2] = (byte)((v >> 16) & 0xFF);
        dst[off + 3] = (byte)((v >> 24) & 0xFF);
    }

    private static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        if (args != null)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--monitors")
                {
                    PrintMonitorsJson();
                    return 0;
                }
            }
        }

        ImageCodecInfo jpegCodec = FindJpegCodec();
        Stream stdout = Console.OpenStandardOutput();

        stdout.WriteByte((byte)'R');
        stdout.WriteByte((byte)'D');
        stdout.WriteByte((byte)'Y');
        stdout.WriteByte(0);
        stdout.Flush();

        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            try
            {
                string[] parts = line.Trim().Split(' ');
                int m = parts.Length >= 1 ? int.Parse(parts[0], CultureInfo.InvariantCulture) : 0;
                double s = parts.Length >= 2 ? double.Parse(parts[1], CultureInfo.InvariantCulture) : 1.0;
                int q = parts.Length >= 3 ? int.Parse(parts[2], CultureInfo.InvariantCulture) : 76;
                bool kf = parts.Length >= 4 && parts[3] == "1";
                bool dirty = parts.Length >= 5 && parts[4] == "1";
                bool showCursor = !(parts.Length >= 6 && parts[5] == "0");
                CaptureAndWriteFrame(stdout, m, s, q, kf, dirty, showCursor, jpegCodec);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Capture loop error: " + ex.Message);
                try
                {
                    WriteInt32LE(stdout, -1);
                    stdout.Flush();
                }
                catch { }
            }
        }
        if (dxgiDup != null) { try { dxgiDup.Dispose(); } catch { } dxgiDup = null; }
        if (capWorker != null) { try { capWorker.Dispose(); } catch { } capWorker = null; }
        return 0;
    }
}
`;

const NATIVE_INPUT_CS = `
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal static class InputHelper
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")]
    private static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, int dwExtraInfo);

    [DllImport("user32.dll")]
    private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll")]
    private static extern short VkKeyScan(char ch);

    [DllImport("user32.dll")]
    private static extern bool LockWorkStation();

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
    private struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    private sealed class MonEntry
    {
        public Rectangle Bounds;
        public string DeviceName;
        public bool Primary;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public InputUnion U;
    }

    private const uint INPUT_MOUSE = 0;
    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    private const uint KEYEVENTF_KEYUP = 0x0002;
    private const uint KEYEVENTF_UNICODE = 0x0004;
    private const uint MOUSEEVENTF_MOVE = 0x0001;
    private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    private const uint MOUSEEVENTF_LEFTUP = 0x0004;
    private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    private const uint MOUSEEVENTF_WHEEL = 0x0800;
    private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

    private static int lastLoggedSendErrTick = 0;

    private static string DecodeB64(string b64)
    {
        if (string.IsNullOrEmpty(b64)) return "";
        return Encoding.UTF8.GetString(Convert.FromBase64String(b64));
    }

    private static void RunOnStaThread(ThreadStart work)
    {
        Thread t = new Thread(work);
        t.SetApartmentState(ApartmentState.STA);
        t.IsBackground = true;
        t.Start();
        t.Join(1200);
    }

    private sealed class Win32InputWorker
    {
        private readonly object queueLock = new object();
        private readonly Queue<string> queue = new Queue<string>();
        private readonly AutoResetEvent workEv = new AutoResetEvent(false);
        private readonly ManualResetEvent startedEv = new ManualResetEvent(false);
        private readonly Thread thread;
        private volatile bool stopping = false;

        private MonEntry[] cachedInputScreens = null;
        private int lastInputScreenTick = 0;

        public Win32InputWorker()
        {
            thread = new Thread(WorkerLoop);
            thread.IsBackground = true;
            thread.Start();
            startedEv.WaitOne(2000);
        }

        public void Enqueue(string line)
        {
            if (string.IsNullOrEmpty(line) || stopping) return;
            lock (queueLock)
            {
                if (line.StartsWith("M|", StringComparison.Ordinal) && queue.Count > 0)
                {
                    int existingCount = queue.Count;
                    for (int i = 0; i < existingCount; i++)
                    {
                        string item = queue.Dequeue();
                        if (!item.StartsWith("M|", StringComparison.Ordinal))
                        {
                            queue.Enqueue(item);
                        }
                    }
                }
                if (queue.Count < 256)
                {
                    queue.Enqueue(line);
                }
            }
            workEv.Set();
        }

        public void Stop()
        {
            stopping = true;
            workEv.Set();
            try { thread.Join(500); } catch { }
        }

        private MonEntry[] GetScreens()
        {
            int now = Environment.TickCount;
            if (cachedInputScreens == null || cachedInputScreens.Length == 0 || unchecked(now - lastInputScreenTick) > 1500)
            {
                List<MonEntry> list = new List<MonEntry>();
                try
                {
                    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdcMon, ref RECT rcMon, IntPtr data)
                    {
                        MONITORINFOEX mi = new MONITORINFOEX();
                        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                        if (GetMonitorInfo(hMon, ref mi))
                        {
                            MonEntry me = new MonEntry();
                            me.Bounds = new Rectangle(
                                mi.rcMonitor.Left,
                                mi.rcMonitor.Top,
                                Math.Max(1, mi.rcMonitor.Right - mi.rcMonitor.Left),
                                Math.Max(1, mi.rcMonitor.Bottom - mi.rcMonitor.Top)
                            );
                            me.Primary = (mi.dwFlags & 1) != 0;
                            me.DeviceName = mi.szDevice ?? "DISPLAY";
                            list.Add(me);
                        }
                        return true;
                    }, IntPtr.Zero);
                }
                catch { }

                if (list.Count > 1)
                {
                    list.Sort(delegate(MonEntry a, MonEntry b)
                    {
                        if (a.Primary != b.Primary) return a.Primary ? -1 : 1;
                        int cx = a.Bounds.X.CompareTo(b.Bounds.X);
                        if (cx != 0) return cx;
                        int cy = a.Bounds.Y.CompareTo(b.Bounds.Y);
                        if (cy != 0) return cy;
                        return string.CompareOrdinal(a.DeviceName, b.DeviceName);
                    });
                }
                if (list.Count == 0)
                {
                    MonEntry fb = new MonEntry();
                    fb.Bounds = new Rectangle(0, 0, Math.Max(640, GetSystemMetrics(0)), Math.Max(480, GetSystemMetrics(1)));
                    fb.Primary = true;
                    fb.DeviceName = "DISPLAY1";
                    list.Add(fb);
                }
                cachedInputScreens = list.ToArray();
                lastInputScreenTick = now;
            }
            return cachedInputScreens;
        }

        private Point MapNormalized(double nx, double ny, int monIdx)
        {
            if (nx < 0.0) nx = 0.0; else if (nx > 1.0) nx = 1.0;
            if (ny < 0.0) ny = 0.0; else if (ny > 1.0) ny = 1.0;
            MonEntry[] screens = GetScreens();
            if (screens == null || screens.Length == 0) return new Point(0, 0);
            if (monIdx < 0 || monIdx >= screens.Length) monIdx = 0;
            Rectangle b = screens[monIdx].Bounds;
            int ax = b.X + (int)Math.Round(nx * Math.Max(0, b.Width - 1));
            int ay = b.Y + (int)Math.Round(ny * Math.Max(0, b.Height - 1));
            ax = Math.Max(b.X, Math.Min(b.Right - 1, ax));
            ay = Math.Max(b.Y, Math.Min(b.Bottom - 1, ay));
            return new Point(ax, ay);
        }

        private void SendMouseAction(Point pt, uint extraFlags, uint mouseData)
        {
            SetCursorPos(pt.X, pt.Y);

            int vLeft = GetSystemMetrics(76);
            int vTop = GetSystemMetrics(77);
            int vW = GetSystemMetrics(78);
            int vH = GetSystemMetrics(79);
            if (vW <= 0 || vH <= 0)
            {
                MonEntry[] screens = GetScreens();
                if (screens != null && screens.Length > 0)
                {
                    int minX = screens[0].Bounds.Left;
                    int minY = screens[0].Bounds.Top;
                    int maxX = screens[0].Bounds.Right;
                    int maxY = screens[0].Bounds.Bottom;
                    for (int i = 1; i < screens.Length; i++)
                    {
                        if (screens[i].Bounds.Left < minX) minX = screens[i].Bounds.Left;
                        if (screens[i].Bounds.Top < minY) minY = screens[i].Bounds.Top;
                        if (screens[i].Bounds.Right > maxX) maxX = screens[i].Bounds.Right;
                        if (screens[i].Bounds.Bottom > maxY) maxY = screens[i].Bounds.Bottom;
                    }
                    vLeft = minX;
                    vTop = minY;
                    vW = Math.Max(1, maxX - minX);
                    vH = Math.Max(1, maxY - minY);
                }
                else
                {
                    vLeft = 0;
                    vTop = 0;
                    vW = Math.Max(640, GetSystemMetrics(0));
                    vH = Math.Max(480, GetSystemMetrics(1));
                }
            }

            int absX = (int)Math.Round(((pt.X - vLeft) + 0.5) * 65536.0 / Math.Max(1, vW));
            int absY = (int)Math.Round(((pt.Y - vTop) + 0.5) * 65536.0 / Math.Max(1, vH));
            if (absX < 0) absX = 0; else if (absX > 65535) absX = 65535;
            if (absY < 0) absY = 0; else if (absY > 65535) absY = 65535;

            int count = extraFlags != 0 ? 2 : 1;
            INPUT[] inputs = new INPUT[count];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].U.mi.dx = absX;
            inputs[0].U.mi.dy = absY;
            inputs[0].U.mi.mouseData = 0;
            inputs[0].U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;

            if (extraFlags != 0)
            {
                inputs[1].type = INPUT_MOUSE;
                inputs[1].U.mi.dx = absX;
                inputs[1].U.mi.dy = absY;
                inputs[1].U.mi.mouseData = mouseData;
                inputs[1].U.mi.dwFlags = extraFlags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            }

            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0)
            {
                int err = Marshal.GetLastWin32Error();
                int now = Environment.TickCount;
                if (lastLoggedSendErrTick == 0 || unchecked(now - lastLoggedSendErrTick) > 5000)
                {
                    lastLoggedSendErrTick = now;
                    Console.Error.WriteLine("SendInput(mouse) returned 0 err=" + err);
                    Console.Error.Flush();
                }
                mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, absX, absY, 0, 0);
                if (extraFlags != 0)
                {
                    mouse_event(extraFlags, 0, 0, unchecked((int)mouseData), 0);
                }
            }
        }

        private static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            INPUT[] inputs = new INPUT[text.Length * 2];
            int idx = 0;
            for (int i = 0; i < text.Length; i++)
            {
                ushort ch = (ushort)text[i];
                inputs[idx].type = INPUT_KEYBOARD;
                inputs[idx].U.ki.wVk = 0;
                inputs[idx].U.ki.wScan = ch;
                inputs[idx].U.ki.dwFlags = KEYEVENTF_UNICODE;
                idx++;
                inputs[idx].type = INPUT_KEYBOARD;
                inputs[idx].U.ki.wVk = 0;
                inputs[idx].U.ki.wScan = ch;
                inputs[idx].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                idx++;
            }
            SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static bool IsExtendedKey(byte vk)
        {
            return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
                   vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
                   vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C ||
                   vk == 0x5D || vk == 0xA3 || vk == 0xA5;
        }

        private static void SendCombo(byte[] modifiers, byte key)
        {
            int count = modifiers.Length * 2 + (key != 0 ? 2 : 0);
            if (count == 0) return;
            INPUT[] inputs = new INPUT[count];
            int idx = 0;
            for (int i = 0; i < modifiers.Length; i++)
            {
                byte m = modifiers[i];
                inputs[idx].type = INPUT_KEYBOARD;
                inputs[idx].U.ki.wVk = m;
                inputs[idx].U.ki.wScan = (ushort)MapVirtualKey(m, 0);
                inputs[idx].U.ki.dwFlags = IsExtendedKey(m) ? KEYEVENTF_EXTENDEDKEY : 0u;
                idx++;
            }
            if (key != 0)
            {
                ushort ksc = (ushort)MapVirtualKey(key, 0);
                uint ext = IsExtendedKey(key) ? KEYEVENTF_EXTENDEDKEY : 0u;
                inputs[idx].type = INPUT_KEYBOARD;
                inputs[idx].U.ki.wVk = key;
                inputs[idx].U.ki.wScan = ksc;
                inputs[idx].U.ki.dwFlags = ext;
                idx++;
                inputs[idx].type = INPUT_KEYBOARD;
                inputs[idx].U.ki.wVk = key;
                inputs[idx].U.ki.wScan = ksc;
                inputs[idx].U.ki.dwFlags = ext | KEYEVENTF_KEYUP;
                idx++;
            }
            for (int i = modifiers.Length - 1; i >= 0; i--)
            {
                byte m = modifiers[i];
                inputs[idx].type = INPUT_KEYBOARD;
                inputs[idx].U.ki.wVk = m;
                inputs[idx].U.ki.wScan = (ushort)MapVirtualKey(m, 0);
                inputs[idx].U.ki.dwFlags = (IsExtendedKey(m) ? KEYEVENTF_EXTENDEDKEY : 0u) | KEYEVENTF_KEYUP;
                idx++;
            }

            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent == 0)
            {
                foreach (byte m in modifiers)
                {
                    byte sc = (byte)MapVirtualKey(m, 0);
                    keybd_event(m, sc, IsExtendedKey(m) ? 1u : 0u, UIntPtr.Zero);
                }
                if (key != 0)
                {
                    byte ksc = (byte)MapVirtualKey(key, 0);
                    uint ext = IsExtendedKey(key) ? 1u : 0u;
                    keybd_event(key, ksc, ext, UIntPtr.Zero);
                    keybd_event(key, ksc, ext | 2u, UIntPtr.Zero);
                }
                for (int i = modifiers.Length - 1; i >= 0; i--)
                {
                    byte sc = (byte)MapVirtualKey(modifiers[i], 0);
                    keybd_event(modifiers[i], sc, (IsExtendedKey(modifiers[i]) ? 1u : 0u) | 2u, UIntPtr.Zero);
                }
            }
        }

        private static byte MapNamedSpecialKey(string tok)
        {
            if (tok == "ENTER") return 0x0D;
            if (tok == "BACKSPACE") return 0x08;
            if (tok == "TAB") return 0x09;
            if (tok == "ESC") return 0x1B;
            if (tok == "DELETE") return 0x2E;
            if (tok == "INSERT") return 0x2D;
            if (tok == "HOME") return 0x24;
            if (tok == "END") return 0x23;
            if (tok == "PGUP") return 0x21;
            if (tok == "PGDN") return 0x22;
            if (tok == "UP") return 0x26;
            if (tok == "DOWN") return 0x28;
            if (tok == "LEFT") return 0x25;
            if (tok == "RIGHT") return 0x27;
            if (tok == "F1") return 0x70;
            if (tok == "F2") return 0x71;
            if (tok == "F3") return 0x72;
            if (tok == "F4") return 0x73;
            if (tok == "F5") return 0x74;
            if (tok == "F6") return 0x75;
            if (tok == "F7") return 0x76;
            if (tok == "F8") return 0x77;
            if (tok == "F9") return 0x78;
            if (tok == "F10") return 0x79;
            if (tok == "F11") return 0x7A;
            if (tok == "F12") return 0x7B;
            return 0;
        }

        private static void SendMappedKeyCombo(string keyStr)
        {
            if (string.IsNullOrEmpty(keyStr)) return;
            int idx = 0;
            List<byte> mods = new List<byte>();
            while (idx < keyStr.Length)
            {
                char c = keyStr[idx];
                if (c == '^') { mods.Add(0x11); idx++; }
                else if (c == '%') { mods.Add(0x12); idx++; }
                else if (c == '+') { mods.Add(0x10); idx++; }
                else break;
            }
            string rest = keyStr.Substring(idx);
            if (string.IsNullOrEmpty(rest)) return;

            if (rest.StartsWith("{") && rest.EndsWith("}") && rest.Length >= 3)
            {
                string inner = rest.Substring(1, rest.Length - 2);
                byte specialVk = MapNamedSpecialKey(inner.ToUpperInvariant());
                if (specialVk != 0)
                {
                    SendCombo(mods.ToArray(), specialVk);
                    return;
                }
                if (inner.Length == 1) rest = inner;
            }

            if (rest.Length == 1)
            {
                char ch = rest[0];
                if (mods.Count == 0)
                {
                    SendUnicodeText(rest);
                    return;
                }
                short vks = VkKeyScan(ch);
                if (vks != -1)
                {
                    byte vk = (byte)(vks & 0xFF);
                    byte shiftState = (byte)((vks >> 8) & 0xFF);
                    if ((shiftState & 1) != 0 && !mods.Contains(0x10)) mods.Add(0x10);
                    SendCombo(mods.ToArray(), vk);
                    return;
                }
            }
        }

        private static void TriggerCtrlAltDel()
        {
            try
            {
                Process.Start(new ProcessStartInfo("taskmgr.exe") { UseShellExecute = true });
            }
            catch { }
        }

        private static void TriggerLockOrSwitchUser()
        {
            try
            {
                Process.Start(new ProcessStartInfo("tsdiscon.exe") { UseShellExecute = false, CreateNoWindow = true });
            }
            catch { }
        }

        private static void LaunchTarget(string app)
        {
            string target = app;
            if (app == "browser") target = "https://www.google.com";
            else if (app == "explorer") target = "explorer.exe";
            else if (app == "terminal") target = "powershell.exe";
            else if (app == "taskmgr") target = "taskmgr.exe";
            else if (app == "settings") target = "ms-settings:";

            if (!string.IsNullOrEmpty(target))
            {
                try
                {
                    Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
                }
                catch { }
            }
        }

        private void ExecuteCommand(string line)
        {
            string[] p = line.Split('|');
            string op = p[0];

            if (op == "M" && p.Length >= 4)
            {
                double nx = double.Parse(p[1], CultureInfo.InvariantCulture);
                double ny = double.Parse(p[2], CultureInfo.InvariantCulture);
                int mon = int.Parse(p[3], CultureInfo.InvariantCulture);
                Point pt = MapNormalized(nx, ny, mon);
                SendMouseAction(pt, 0, 0);
            }
            else if ((op == "D" || op == "U") && p.Length >= 5)
            {
                double nx = double.Parse(p[1], CultureInfo.InvariantCulture);
                double ny = double.Parse(p[2], CultureInfo.InvariantCulture);
                string btn = p[3];
                int mon = int.Parse(p[4], CultureInfo.InvariantCulture);
                Point pt = MapNormalized(nx, ny, mon);
                if (op == "D")
                {
                    uint fl = btn == "right" ? MOUSEEVENTF_RIGHTDOWN : btn == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN;
                    SendMouseAction(pt, fl, 0);
                }
                else
                {
                    uint fl = btn == "right" ? MOUSEEVENTF_RIGHTUP : btn == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP;
                    SendMouseAction(pt, fl, 0);
                }
            }
            else if (op == "W" && p.Length >= 5)
            {
                double nx = double.Parse(p[1], CultureInfo.InvariantCulture);
                double ny = double.Parse(p[2], CultureInfo.InvariantCulture);
                int dy = int.Parse(p[3], CultureInfo.InvariantCulture);
                int mon = int.Parse(p[4], CultureInfo.InvariantCulture);
                Point pt = MapNormalized(nx, ny, mon);
                int delta = dy > 0 ? -120 : 120;
                SendMouseAction(pt, MOUSEEVENTF_WHEEL, unchecked((uint)delta));
            }
            else if ((op == "T" || op == "U") && p.Length == 2)
            {
                string uniStr = DecodeB64(p[1]);
                if (!string.IsNullOrEmpty(uniStr)) SendUnicodeText(uniStr);
            }
            else if (op == "K" && p.Length >= 2)
            {
                string keyStr = DecodeB64(p[1]);
                if (!string.IsNullOrEmpty(keyStr)) SendMappedKeyCombo(keyStr);
            }
            else if (op == "S" && p.Length >= 2)
            {
                string c = p[1];
                if (c == "win_key") SendCombo(new byte[0], 0x5B);
                else if (c == "win_r") SendCombo(new byte[] { 0x5B }, 0x52);
                else if (c == "win_d") SendCombo(new byte[] { 0x5B }, 0x44);
                else if (c == "win_e") SendCombo(new byte[] { 0x5B }, 0x45);
                else if (c == "alt_tab") SendCombo(new byte[] { 0x12 }, 0x09);
                else if (c == "alt_f4") SendCombo(new byte[] { 0x12 }, 0x73);
                else if (c == "task_mgr") SendCombo(new byte[] { 0x11, 0x10 }, 0x1B);
                else if (c == "print_screen") SendCombo(new byte[0], 0x2C);
                else if (c == "win_l")
                {
                    if (!LockWorkStation()) TriggerLockOrSwitchUser();
                }
                else if (c == "switch_user")
                {
                    TriggerLockOrSwitchUser();
                }
                else if (c == "ctrl_alt_del")
                {
                    TriggerCtrlAltDel();
                }
            }
            else if (op == "C" && p.Length >= 2)
            {
                string txt = DecodeB64(p[1]);
                RunOnStaThread(delegate { try { Clipboard.SetText(txt); } catch { } });
            }
            else if (op == "G")
            {
                string txt = "";
                RunOnStaThread(delegate { try { txt = Clipboard.ContainsText() ? Clipboard.GetText() : ""; } catch { } });
                Console.Out.WriteLine("CLIP:" + Convert.ToBase64String(Encoding.UTF8.GetBytes(txt)));
                Console.Out.Flush();
            }
            else if (op == "L" && p.Length >= 2)
            {
                string app = DecodeB64(p[1]);
                LaunchTarget(app);
            }
        }

        private void WorkerLoop()
        {
            Console.Out.WriteLine("RDY");
            Console.Out.Flush();
            startedEv.Set();

            while (!stopping)
            {
                string nextLine = null;
                lock (queueLock)
                {
                    if (queue.Count > 0)
                    {
                        nextLine = queue.Dequeue();
                    }
                }
                if (nextLine == null)
                {
                    workEv.WaitOne(250);
                    continue;
                }
                try
                {
                    ExecuteCommand(nextLine);
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("Input command error: " + ex.Message);
                    Console.Error.Flush();
                }
            }
        }
    }

    private static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }

        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        Win32InputWorker worker = new Win32InputWorker();
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            worker.Enqueue(line.Trim());
        }
        worker.Stop();
        return 0;
    }
}
`;

const NATIVE_LOCK_CS = `
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal class LockCoverForm : Form
{
    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private readonly bool isPrimaryScreen;
    public volatile bool AllowExit = false;

    public LockCoverForm(Rectangle bounds, bool isPrimary)
    {
        isPrimaryScreen = isPrimary;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Bounds = bounds;
        TopMost = true;
        ShowInTaskbar = false;
        BackColor = Color.FromArgb(11, 13, 18);
        KeyPreview = true;
        DoubleBuffered = true;

        if (isPrimaryScreen)
        {
            Paint += OnPaintLockCard;
        }
        FormClosing += delegate(object s, FormClosingEventArgs e)
        {
            if (!AllowExit) e.Cancel = true;
        };
        KeyDown += delegate(object s, KeyEventArgs e)
        {
            e.SuppressKeyPress = true;
            e.Handled = true;
        };
    }

    public void EnsureOnTop()
    {
        try
        {
            if (!IsHandleCreated) return;
            SetWindowPos(Handle, HWND_TOPMOST, Bounds.X, Bounds.Y, Bounds.Width, Bounds.Height, 0x0040);
            if (isPrimaryScreen)
            {
                Activate();
                Cursor.Position = new Point(Bounds.X + Bounds.Width / 2, Bounds.Y + Bounds.Height / 2);
            }
        }
        catch { }
    }

    private void OnPaintLockCard(object sender, PaintEventArgs e)
    {
        Graphics g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        int cw = Math.Min(640, Width - 60);
        int ch = 280;
        int cx = (Width - cw) / 2;
        int cy = (Height - ch) / 2;

        using (SolidBrush cardBg = new SolidBrush(Color.FromArgb(19, 22, 29)))
        using (Pen borderPen = new Pen(Color.FromArgb(16, 185, 129), 2))
        using (SolidBrush emeraldBr = new SolidBrush(Color.FromArgb(16, 185, 129)))
        using (SolidBrush brightBr = new SolidBrush(Color.FromArgb(52, 211, 153)))
        using (SolidBrush boxBg = new SolidBrush(Color.FromArgb(11, 20, 17)))
        using (SolidBrush glowBr = new SolidBrush(Color.FromArgb(209, 250, 229)))
        using (SolidBrush whiteBg = new SolidBrush(Color.FromArgb(244, 246, 250)))
        using (SolidBrush mutedBg = new SolidBrush(Color.FromArgb(156, 163, 175)))
        using (Pen eyeOuterPen = new Pen(Color.FromArgb(16, 185, 129), 3.4f))
        using (Pen eyeInnerPen = new Pen(Color.FromArgb(52, 211, 153), 2.8f))
        using (Font fTag = new Font("Segoe UI", 9.5f, FontStyle.Bold))
        using (Font fTitle = new Font("Segoe UI", 18f, FontStyle.Bold))
        using (Font fSub = new Font("Segoe UI", 10.5f))
        using (StringFormat sf = new StringFormat())
        {
            sf.Alignment = StringAlignment.Center;
            g.FillRectangle(cardBg, cx, cy, cw, ch);
            g.DrawRectangle(borderPen, cx, cy, cw, ch);
            g.FillRectangle(emeraldBr, cx, cy, cw, 5);

            int lx = cx + (cw - 64) / 2;
            int ly = cy + 28;
            g.FillRectangle(boxBg, lx, ly, 64, 64);
            using (Pen boxPen = new Pen(Color.FromArgb(40, 16, 185, 129), 1.5f))
            {
                g.DrawRectangle(boxPen, lx, ly, 64, 64);
            }
            float mcx = lx + 32f;
            float mcy = ly + 32f;
            using (GraphicsPath ep = new GraphicsPath())
            {
                ep.AddBezier(mcx - 22f, mcy, mcx - 10f, mcy - 16f, mcx + 10f, mcy - 16f, mcx + 22f, mcy);
                ep.AddBezier(mcx + 22f, mcy, mcx + 10f, mcy + 16f, mcx - 10f, mcy + 16f, mcx - 22f, mcy);
                g.DrawPath(eyeOuterPen, ep);
            }
            g.DrawEllipse(eyeInnerPen, mcx - 11f, mcy - 11f, 22f, 22f);
            g.FillEllipse(brightBr, mcx - 4.5f, mcy - 4.5f, 9f, 9f);
            g.FillEllipse(glowBr, mcx - 2f, mcy - 2f, 4f, 4f);

            g.DrawString("vDesk • ACESSO REMOTO", fTag, brightBr, cx + cw / 2f, cy + 106, sf);
            g.DrawString("ESTAÇÃO BLOQUEADA", fTitle, whiteBg, cx + cw / 2f, cy + 134, sf);
            g.DrawString("Este computador foi bloqueado remotamente pela equipe de TI.", fSub, mutedBg, cx + cw / 2f, cy + 184, sf);
            g.DrawString("Aguarde a liberação remota para continuar utilizando o sistema.", fSub, mutedBg, cx + cw / 2f, cy + 210, sf);
        }
    }
}

internal static class LockOverlayApp
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [STAThread]
    private static int Main()
    {
        try { SetProcessDPIAware(); } catch { }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        Screen[] screens = Screen.AllScreens;
        if (screens == null || screens.Length == 0) return 1;

        List<LockCoverForm> forms = new List<LockCoverForm>();
        LockCoverForm primaryForm = null;
        for (int i = 0; i < screens.Length; i++)
        {
            bool isPrim = screens[i].Primary || (i == 0 && primaryForm == null);
            LockCoverForm f = new LockCoverForm(screens[i].Bounds, isPrim);
            forms.Add(f);
            if (isPrim) primaryForm = f;
        }
        if (primaryForm == null) primaryForm = forms[0];

        foreach (LockCoverForm f in forms)
        {
            f.Show();
            f.EnsureOnTop();
        }
        try { Cursor.Hide(); } catch { }

        System.Windows.Forms.Timer topTimer = new System.Windows.Forms.Timer();
        topTimer.Interval = 220;
        topTimer.Tick += delegate
        {
            foreach (LockCoverForm f in forms) f.EnsureOnTop();
        };
        topTimer.Start();

        Thread stdinThread = new Thread(delegate()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (line.Trim().Equals("UNLOCK", StringComparison.OrdinalIgnoreCase)) break;
                }
            }
            catch { }
            try
            {
                if (!primaryForm.IsDisposed && primaryForm.IsHandleCreated)
                {
                    primaryForm.BeginInvoke((MethodInvoker)delegate
                    {
                        topTimer.Stop();
                        try { Cursor.Show(); } catch { }
                        foreach (LockCoverForm f in forms)
                        {
                            f.AllowExit = true;
                            try { f.Close(); } catch { }
                        }
                        Application.ExitThread();
                    });
                }
            }
            catch { Environment.Exit(0); }
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        Application.Run(primaryForm);
        return 0;
    }
}
`;

const NATIVE_BORDER_CS = `
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

internal static class LayeredNative
{
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);

    [DllImport("user32.dll")]
    public static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll")]
    public static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    public static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll")]
    public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hObject);

    [DllImport("gdi32.dll")]
    public static extern bool DeleteObject(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    public struct SIZE { public int cx; public int cy; }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    public struct BLENDFUNCTION
    {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

    public static void PushBitmap(IntPtr hwnd, Bitmap bmp, int x, int y, int w, int h)
    {
        if (hwnd == IntPtr.Zero || bmp == null || w <= 0 || h <= 0) return;
        IntPtr screenDc = GetDC(IntPtr.Zero);
        IntPtr memDc = CreateCompatibleDC(screenDc);
        IntPtr hBmp = IntPtr.Zero;
        IntPtr oldBmp = IntPtr.Zero;
        try
        {
            hBmp = bmp.GetHbitmap(Color.FromArgb(0));
            oldBmp = SelectObject(memDc, hBmp);
            POINT ptDst = new POINT { X = x, Y = y };
            SIZE sz = new SIZE { cx = w, cy = h };
            POINT ptSrc = new POINT { X = 0, Y = 0 };
            BLENDFUNCTION blend = new BLENDFUNCTION
            {
                BlendOp = 0,
                BlendFlags = 0,
                SourceConstantAlpha = 255,
                AlphaFormat = 1
            };
            UpdateLayeredWindow(hwnd, screenDc, ref ptDst, ref sz, memDc, ref ptSrc, 0, ref blend, 2);
        }
        finally
        {
            if (oldBmp != IntPtr.Zero) SelectObject(memDc, oldBmp);
            if (hBmp != IntPtr.Zero) DeleteObject(hBmp);
            DeleteDC(memDc);
            ReleaseDC(IntPtr.Zero, screenDc);
        }
    }
}

internal class RemoteIndicatorHudForm : Form
{
    private const int HudAlertSize = 216;
    private const int HudRestSize = 42;
    private readonly Stopwatch sw = new Stopwatch();
    private System.Windows.Forms.Timer animTimer;
    private Rectangle monitorBounds;
    private int lastRenderTick = -1;

    public RemoteIndicatorHudForm(int monIndex)
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        TopMost = true;
        Width = HudAlertSize;
        Height = HudAlertSize;

        ApplyMonitor(monIndex, true);

        animTimer = new System.Windows.Forms.Timer();
        animTimer.Interval = 16;
        animTimer.Tick += delegate { OnTickHud(); };
        animTimer.Start();
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000 | 0x00000008;
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        RenderFrame();
    }

    public void ApplyMonitor(int monIndex, bool restartAnim)
    {
        Screen[] screens = RemoteBorderManager.GetOrderedScreens();
        if (screens == null || screens.Length == 0) return;
        if (monIndex < 0 || monIndex >= screens.Length) monIndex = 0;
        monitorBounds = screens[monIndex].Bounds;
        if (restartAnim)
        {
            sw.Reset();
            sw.Start();
            if (animTimer != null) animTimer.Interval = 16;
        }
        lastRenderTick = -1;
        RenderFrame();
    }

    public void EnsureTopMost()
    {
        try
        {
            if (IsHandleCreated)
            {
                LayeredNative.SetWindowPos(Handle, LayeredNative.HWND_TOPMOST, Left, Top, Width, Height, 0x0010 | 0x0002 | 0x0001 | 0x4000);
            }
        }
        catch { }
    }

    private void OnTickHud()
    {
        if (IsDisposed || !IsHandleCreated) return;
        double sec = sw.Elapsed.TotalSeconds;
        int desiredInterval = sec < 2.95 ? 16 : 110;
        if (animTimer.Interval != desiredInterval) animTimer.Interval = desiredInterval;
        RenderFrame();
    }

    private static double EaseInOut(double t)
    {
        if (t <= 0.0) return 0.0;
        if (t >= 1.0) return 1.0;
        return t < 0.5 ? 4.0 * t * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 3.0) / 2.0;
    }

    private static double Lerp(double a, double b, double t)
    {
        return a + (b - a) * t;
    }

    private static PointF P(float ox, float oy, float s, float x, float y)
    {
        return new PointF(ox + x * s, oy + y * s);
    }

    private static GraphicsPath CreateLeftEyeRibbonPath(float ox, float oy, float s)
    {
        GraphicsPath gp = new GraphicsPath(FillMode.Alternate);
        gp.StartFigure();
        gp.AddBezier(P(ox, oy, s, 36f, 256f), P(ox, oy, s, 102f, 344f), P(ox, oy, s, 178f, 382f), P(ox, oy, s, 256f, 382f));
        gp.AddBezier(P(ox, oy, s, 256f, 382f), P(ox, oy, s, 324f, 382f), P(ox, oy, s, 368f, 328f), P(ox, oy, s, 368f, 256f));
        gp.AddBezier(P(ox, oy, s, 368f, 256f), P(ox, oy, s, 368f, 188f), P(ox, oy, s, 320f, 144f), P(ox, oy, s, 256f, 144f));
        gp.AddLine(P(ox, oy, s, 256f, 144f), P(ox, oy, s, 222f, 164f));
        gp.AddBezier(P(ox, oy, s, 222f, 164f), P(ox, oy, s, 162f, 168f), P(ox, oy, s, 96f, 196f), P(ox, oy, s, 36f, 256f));
        gp.CloseFigure();

        gp.StartFigure();
        gp.AddBezier(P(ox, oy, s, 96f, 256f), P(ox, oy, s, 142f, 302f), P(ox, oy, s, 198f, 326f), P(ox, oy, s, 256f, 326f));
        gp.AddArc(ox + 186f * s, oy + 186f * s, Math.Max(2f, 140f * s), Math.Max(2f, 140f * s), 90f, -180f);
        gp.AddBezier(P(ox, oy, s, 256f, 186f), P(ox, oy, s, 202f, 186f), P(ox, oy, s, 146f, 210f), P(ox, oy, s, 96f, 256f));
        gp.CloseFigure();
        return gp;
    }

    private static GraphicsPath CreateRoundRect(Rectangle rect, int rad)
    {
        GraphicsPath gp = new GraphicsPath();
        int d = Math.Max(2, rad * 2);
        if (d > rect.Width) d = rect.Width;
        if (d > rect.Height) d = rect.Height;
        gp.AddArc(rect.X, rect.Y, d, d, 180, 90);
        gp.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
        gp.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
        gp.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
        gp.CloseFigure();
        return gp;
    }

    private void RenderFrame()
    {
        if (!IsHandleCreated || IsDisposed || monitorBounds.Width <= 0) return;

        double sec = sw.Elapsed.TotalSeconds;
        int frameTick = Environment.TickCount;
        if (lastRenderTick != -1 && sec > 2.95 && unchecked(frameTick - lastRenderTick) < 95) return;
        lastRenderTick = frameTick;

        double dockT = 0.0;
        if (sec > 2.45)
        {
            dockT = EaseInOut((sec - 2.45) / 0.42);
        }

        int curSize = (int)Math.Round(Lerp(HudAlertSize, HudRestSize, dockT));
        int centerLeft = monitorBounds.X + (monitorBounds.Width - HudAlertSize) / 2;
        int centerTop = monitorBounds.Y + (monitorBounds.Height - HudAlertSize) / 2;
        int restLeft = monitorBounds.Right - HudRestSize - 14;
        int restTop = monitorBounds.Y + 14;

        int winX = (int)Math.Round(Lerp(centerLeft, restLeft, dockT));
        int winY = (int)Math.Round(Lerp(centerTop, restTop, dockT));

        using (Bitmap bmp = new Bitmap(curSize, curSize, PixelFormat.Format32bppPArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                int cardAlpha = (int)Math.Round(Lerp(212, 196, dockT));
                int borderAlpha = (int)Math.Round(Lerp(105, 115, dockT));
                int corner = (int)Math.Round(Lerp(30, 11, dockT));
                Rectangle cardRect = new Rectangle(1, 1, curSize - 3, curSize - 3);
                using (GraphicsPath cardPath = CreateRoundRect(cardRect, corner))
                using (LinearGradientBrush cardBg = new LinearGradientBrush(cardRect, Color.FromArgb(cardAlpha, 5, 22, 13), Color.FromArgb(cardAlpha, 2, 10, 6), 45f))
                using (Pen cardBorder = new Pen(Color.FromArgb(borderAlpha, 16, 185, 129), 1.25f))
                {
                    g.FillPath(cardBg, cardPath);
                    g.DrawPath(cardBorder, cardPath);
                }

                float cx = curSize * 0.5f;
                float cy = curSize * 0.5f;
                float eyeSize = curSize * (float)Lerp(0.75, 0.72, dockT);

                double u = Math.Min(1.0, sec / 2.5);
                bool resting = (sec >= 2.5);

                double eyeScaleY = 1.0;
                double eyeScaleX = 1.0;
                double eyeAlpha = 1.0;
                double flexDeg = 0.0;
                double dotScale = 1.0;
                double bloomScale = 1.0;
                double radScale = 0.0;
                double radAlpha = 0.0;

                if (!resting)
                {
                    if (u < 0.24)
                    {
                        double k = EaseInOut(u / 0.24);
                        eyeScaleY = Lerp(0.06, 1.015, k);
                        eyeScaleX = Lerp(1.045, 0.994, k);
                        eyeAlpha = Lerp(0.32, 1.0, k);
                        flexDeg = Lerp(1.8, 0.0, k);
                        dotScale = Lerp(0.82, 1.05, k);
                        bloomScale = Lerp(0.78, 1.08, k);
                    }
                    else if (u < 0.33)
                    {
                        double k = EaseInOut((u - 0.24) / 0.09);
                        eyeScaleY = Lerp(1.015, 1.0, k);
                        eyeScaleX = Lerp(0.994, 1.0, k);
                    }
                    else if (u < 0.44)
                    {
                        double k = EaseInOut((u - 0.33) / 0.11);
                        eyeScaleY = Lerp(1.0, 0.05, k);
                        eyeScaleX = Lerp(1.0, 1.04, k);
                        eyeAlpha = Lerp(1.0, 0.96, k);
                        flexDeg = Lerp(0.0, 2.4, k);
                        dotScale = Lerp(1.0, 1.46, k);
                        bloomScale = Lerp(1.0, 1.62, k);
                    }
                    else if (u < 0.60)
                    {
                        double k = EaseInOut((u - 0.44) / 0.16);
                        eyeScaleY = Lerp(0.05, 1.0, k);
                        eyeScaleX = Lerp(1.04, 1.0, k);
                        eyeAlpha = Lerp(0.96, 1.0, k);
                        flexDeg = Lerp(2.4, 0.0, k);
                        dotScale = Lerp(1.46, 1.0, k);
                        bloomScale = Lerp(1.62, 1.0, k);
                    }
                    else
                    {
                        double breath = 0.5 + 0.5 * Math.Sin((u - 0.60) * Math.PI * 2.5);
                        dotScale = 1.0 + 0.12 * breath;
                        bloomScale = 0.96 + 0.18 * breath;
                    }

                    radScale = Lerp(0.30, 1.15, EaseInOut(u));
                    radAlpha = u < 0.20 ? Lerp(0.0, 0.42, u / 0.20) : Lerp(0.42, 0.0, (u - 0.20) / 0.80);
                }
                else
                {
                    double breath = 0.5 + 0.5 * Math.Sin((sec - 2.5) * (2.0 * Math.PI / 3.0));
                    dotScale = 1.0 + 0.15 * breath;
                    bloomScale = 0.95 + 0.22 * breath;
                }

                if (radAlpha > 0.02)
                {
                    float rr = eyeSize * 0.48f * (float)radScale;
                    using (GraphicsPath gpRad = new GraphicsPath())
                    {
                        gpRad.AddEllipse(cx - rr, cy - rr, rr * 2f, rr * 2f);
                        using (PathGradientBrush pgb = new PathGradientBrush(gpRad))
                        {
                            pgb.CenterColor = Color.FromArgb((int)Math.Round(radAlpha * 180), 28, 255, 137);
                            pgb.SurroundColors = new Color[] { Color.FromArgb(0, 16, 185, 129) };
                            g.FillPath(pgb, gpRad);
                        }
                    }
                }

                float ox = cx - eyeSize * 0.5f;
                float oy = cy - eyeSize * 0.5f;
                float s = Math.Max(8f, eyeSize) / 512f;
                int ea = Math.Max(0, Math.Min(255, (int)Math.Round(eyeAlpha * 255.0)));

                GraphicsState stLid = g.Save();
                g.TranslateTransform(cx, cy);
                g.ScaleTransform((float)eyeScaleX, (float)eyeScaleY);
                g.TranslateTransform(-cx, -cy);

                RectangleF gradBox = new RectangleF(ox, oy, eyeSize, eyeSize);
                using (GraphicsPath leftRib = CreateLeftEyeRibbonPath(ox, oy, s))
                using (GraphicsPath rightRib = CreateLeftEyeRibbonPath(ox, oy, s))
                using (LinearGradientBrush ribABrush = new LinearGradientBrush(gradBox, Color.FromArgb(ea, 11, 114, 62), Color.FromArgb(ea, 43, 227, 122), 36f))
                using (LinearGradientBrush ribBBrush = new LinearGradientBrush(gradBox, Color.FromArgb(ea, 53, 240, 135), Color.FromArgb(ea, 12, 130, 68), 36f))
                {
                    if (Math.Abs(flexDeg) > 0.01)
                    {
                        using (Matrix mA = new Matrix())
                        {
                            mA.RotateAt((float)(-flexDeg), new PointF(cx, cy));
                            leftRib.Transform(mA);
                        }
                    }
                    using (Matrix mB = new Matrix())
                    {
                        mB.RotateAt((float)(180.0 + flexDeg), new PointF(cx, cy));
                        rightRib.Transform(mB);
                    }

                    g.FillPath(ribABrush, leftRib);
                    GraphicsState stTop = g.Save();
                    g.SetClip(new RectangleF(ox - 4f, oy - 4f, eyeSize + 8f, 256f * s + 4f), CombineMode.Intersect);
                    using (Pen shPen = new Pen(Color.FromArgb((int)(ea * 0.52), 1, 14, 7), Math.Max(1.2f, 16f * s)))
                    {
                        shPen.LineJoin = LineJoin.Round;
                        g.DrawPath(shPen, rightRib);
                    }
                    g.Restore(stTop);

                    g.FillPath(ribBBrush, rightRib);

                    GraphicsState stBot = g.Save();
                    g.SetClip(new RectangleF(ox - 4f, oy + 256f * s, eyeSize + 8f, 260f * s), CombineMode.Intersect);
                    using (Pen shPen2 = new Pen(Color.FromArgb((int)(ea * 0.52), 1, 14, 7), Math.Max(1.2f, 16f * s)))
                    {
                        shPen2.LineJoin = LineJoin.Round;
                        g.DrawPath(shPen2, leftRib);
                    }
                    g.FillPath(ribABrush, leftRib);
                    g.Restore(stBot);
                }
                g.Restore(stLid);

                float rOuter = Math.Max(3f, 62f * s * (float)bloomScale);
                float rMid = Math.Max(2f, 24f * s * (float)bloomScale);
                float rCore = Math.Max(1.6f, 11.5f * s * (float)dotScale);
                using (SolidBrush b1 = new SolidBrush(Color.FromArgb(46, 28, 255, 137)))
                using (SolidBrush b2 = new SolidBrush(Color.FromArgb(115, 52, 211, 153)))
                using (SolidBrush b3 = new SolidBrush(Color.FromArgb(242, 255, 248)))
                {
                    g.FillEllipse(b1, cx - rOuter, cy - rOuter, rOuter * 2f, rOuter * 2f);
                    g.FillEllipse(b2, cx - rMid, cy - rMid, rMid * 2f, rMid * 2f);
                    g.FillEllipse(b3, cx - rCore, cy - rCore, rCore * 2f, rCore * 2f);
                }
            }

            LayeredNative.PushBitmap(Handle, bmp, winX, winY, curSize, curSize);
        }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && animTimer != null)
        {
            try { animTimer.Stop(); animTimer.Dispose(); } catch { }
            animTimer = null;
        }
        base.Dispose(disposing);
    }
}

internal class EdgeStripForm : Form
{
    private readonly int edgeKind; // 0=Top, 1=Bottom, 2=Left, 3=Right
    private Rectangle stripBounds = Rectangle.Empty;

    public EdgeStripForm(int kind)
    {
        edgeKind = kind;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        TopMost = true;
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000 | 0x00000008;
            return cp;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        if (stripBounds.Width > 0 && stripBounds.Height > 0)
        {
            RenderStrip();
        }
    }

    public void SetStripBounds(Rectangle b)
    {
        stripBounds = b;
        Bounds = b;
        if (IsHandleCreated)
        {
            RenderStrip();
            EnsureTopMost();
        }
    }

    public void EnsureTopMost()
    {
        try
        {
            if (IsHandleCreated && stripBounds.Width > 0 && stripBounds.Height > 0)
            {
                LayeredNative.SetWindowPos(Handle, LayeredNative.HWND_TOPMOST, stripBounds.X, stripBounds.Y, stripBounds.Width, stripBounds.Height, 0x0010 | 0x0002 | 0x0001 | 0x4000);
            }
        }
        catch { }
    }

    private void RenderStrip()
    {
        if (!IsHandleCreated || IsDisposed || stripBounds.Width <= 0 || stripBounds.Height <= 0) return;
        int w = stripBounds.Width;
        int h = stripBounds.Height;
        int accent = Math.Min(22, (edgeKind < 2 ? w : h) / 4);

        using (Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb))
        {
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.Transparent);
                using (SolidBrush shadow = new SolidBrush(Color.FromArgb(64, 2, 16, 10)))
                using (SolidBrush baseJade = new SolidBrush(Color.FromArgb(165, 16, 185, 129)))
                using (SolidBrush cornerJade = new SolidBrush(Color.FromArgb(230, 52, 211, 153)))
                {
                    if (edgeKind == 0) // Top strip (w x 4)
                    {
                        g.FillRectangle(shadow, 0, 0, w, 1);
                        g.FillRectangle(baseJade, 1, 1, Math.Max(1, w - 2), 2);
                        g.FillRectangle(cornerJade, 1, 1, accent, 2);
                        g.FillRectangle(cornerJade, Math.Max(1, w - 1 - accent), 1, accent, 2);
                    }
                    else if (edgeKind == 1) // Bottom strip (w x 4)
                    {
                        g.FillRectangle(shadow, 0, h - 1, w, 1);
                        g.FillRectangle(baseJade, 1, 1, Math.Max(1, w - 2), 2);
                        g.FillRectangle(cornerJade, 1, 1, accent, 2);
                        g.FillRectangle(cornerJade, Math.Max(1, w - 1 - accent), 1, accent, 2);
                    }
                    else if (edgeKind == 2) // Left strip (4 x h-8)
                    {
                        g.FillRectangle(shadow, 0, 0, 1, h);
                        g.FillRectangle(baseJade, 1, 0, 2, h);
                        g.FillRectangle(cornerJade, 1, 0, 2, accent);
                        g.FillRectangle(cornerJade, 1, Math.Max(0, h - accent), 2, accent);
                    }
                    else // Right strip (4 x h-8)
                    {
                        g.FillRectangle(shadow, w - 1, 0, 1, h);
                        g.FillRectangle(baseJade, 1, 0, 2, h);
                        g.FillRectangle(cornerJade, 1, 0, 2, accent);
                        g.FillRectangle(cornerJade, 1, Math.Max(0, h - accent), 2, accent);
                    }
                }
            }

            LayeredNative.PushBitmap(Handle, bmp, stripBounds.X, stripBounds.Y, w, h);
        }
    }
}

internal static class RemoteBorderManager
{
    private const int StripThickness = 4;
    private static int currentMonitor = -1;
    private static Rectangle currentBounds = Rectangle.Empty;

    public static Screen[] GetOrderedScreens()
    {
        Screen[] raw = Screen.AllScreens;
        if (raw == null) return new Screen[0];
        if (raw.Length > 1)
        {
            Array.Sort(raw, delegate(Screen a, Screen b)
            {
                if (a.Primary != b.Primary) return a.Primary ? -1 : 1;
                int cx = a.Bounds.X.CompareTo(b.Bounds.X);
                if (cx != 0) return cx;
                int cy = a.Bounds.Y.CompareTo(b.Bounds.Y);
                if (cy != 0) return cy;
                return string.CompareOrdinal(a.DeviceName, b.DeviceName);
            });
        }
        return raw;
    }

    private static bool ApplyMonitor(int monIndex, EdgeStripForm topS, EdgeStripForm botS, EdgeStripForm leftS, EdgeStripForm rightS)
    {
        Screen[] screens = GetOrderedScreens();
        if (screens == null || screens.Length == 0) return false;
        if (monIndex < 0 || monIndex >= screens.Length) monIndex = 0;
        Rectangle b = screens[monIndex].Bounds;
        if (currentMonitor == monIndex && currentBounds == b) return false;
        currentMonitor = monIndex;
        currentBounds = b;

        int t = StripThickness;
        topS.SetStripBounds(new Rectangle(b.X, b.Y, b.Width, t));
        botS.SetStripBounds(new Rectangle(b.X, b.Bottom - t, b.Width, t));
        leftS.SetStripBounds(new Rectangle(b.X, b.Y + t, t, Math.Max(2, b.Height - t * 2)));
        rightS.SetStripBounds(new Rectangle(b.Right - t, b.Y + t, t, Math.Max(2, b.Height - t * 2)));
        return true;
    }

    private static void KillOtherBorderProcesses()
    {
        try
        {
            int selfPid = Process.GetCurrentProcess().Id;
            Process[] all = Process.GetProcesses();
            foreach (Process p in all)
            {
                try
                {
                    if (p.Id == selfPid) continue;
                    string pn = p.ProcessName ?? "";
                    if (pn.StartsWith("vdesk-border", StringComparison.OrdinalIgnoreCase))
                    {
                        p.Kill();
                    }
                }
                catch { }
            }
        }
        catch { }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try { LayeredNative.SetProcessDPIAware(); } catch { }
        KillOtherBorderProcesses();

        int initialMon = 0;
        if (args != null && args.Length > 0)
        {
            int parsed;
            if (int.TryParse(args[0], out parsed)) initialMon = parsed;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        EdgeStripForm topS = new EdgeStripForm(0);
        EdgeStripForm botS = new EdgeStripForm(1);
        EdgeStripForm leftS = new EdgeStripForm(2);
        EdgeStripForm rightS = new EdgeStripForm(3);
        ApplyMonitor(initialMon, topS, botS, leftS, rightS);
        botS.Show();
        leftS.Show();
        rightS.Show();

        RemoteIndicatorHudForm hud = new RemoteIndicatorHudForm(initialMon);
        hud.Show();

        System.Windows.Forms.Timer topTimer = new System.Windows.Forms.Timer();
        topTimer.Interval = 5000;
        topTimer.Tick += delegate
        {
            topS.EnsureTopMost();
            botS.EnsureTopMost();
            leftS.EnsureTopMost();
            rightS.EnsureTopMost();
            hud.EnsureTopMost();
        };
        topTimer.Start();

        Thread stdinThread = new Thread(delegate()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    string t = line.Trim();
                    if (t.Equals("STOP", StringComparison.OrdinalIgnoreCase)) break;
                    if (t.StartsWith("MON ", StringComparison.OrdinalIgnoreCase))
                    {
                        int nextMon;
                        if (int.TryParse(t.Substring(4).Trim(), out nextMon))
                        {
                            try
                            {
                                if (!topS.IsDisposed && topS.IsHandleCreated)
                                {
                                    topS.BeginInvoke((MethodInvoker)delegate
                                    {
                                        if (ApplyMonitor(nextMon, topS, botS, leftS, rightS))
                                        {
                                            if (!hud.IsDisposed) hud.ApplyMonitor(nextMon, false);
                                        }
                                    });
                                }
                            }
                            catch { }
                        }
                    }
                }
            }
            catch { }
            try
            {
                if (!topS.IsDisposed && topS.IsHandleCreated)
                {
                    topS.BeginInvoke((MethodInvoker)delegate
                    {
                        topTimer.Stop();
                        try { if (!hud.IsDisposed) hud.Close(); } catch { }
                        try { if (!botS.IsDisposed) botS.Close(); } catch { }
                        try { if (!leftS.IsDisposed) leftS.Close(); } catch { }
                        try { if (!rightS.IsDisposed) rightS.Close(); } catch { }
                        topS.Close();
                        Application.ExitThread();
                    });
                }
            }
            catch { Environment.Exit(0); }
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        Application.Run(topS);
        return 0;
    }
}
`;


const NATIVE_CONSENT_CS = `
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal class ConsentDialogForm : Form
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    private static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    private string resultCode = "DENY";
    private bool decided = false;
    private int secondsLeft = 45;
    private Label lblCountdown;
    private System.Windows.Forms.Timer countdownTimer;

    public string ResultCode { get { return resultCode; } }

    public ConsentDialogForm(string adminName, string hostName)
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        Width = 450;
        Height = 252;
        TopMost = true;
        ShowInTaskbar = true;
        BackColor = Color.FromArgb(19, 22, 29);
        DoubleBuffered = true;
        Text = "vDesk — Solicitação de Acesso Remoto";

        Paint += delegate(object s, PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (SolidBrush emeraldBr = new SolidBrush(Color.FromArgb(16, 185, 129)))
            using (SolidBrush brightBr = new SolidBrush(Color.FromArgb(52, 211, 153)))
            using (SolidBrush glowBr = new SolidBrush(Color.FromArgb(209, 250, 229)))
            using (SolidBrush boxBg = new SolidBrush(Color.FromArgb(11, 20, 17)))
            using (Pen borderPen = new Pen(Color.FromArgb(46, 54, 70), 1f))
            using (Pen boxPen = new Pen(Color.FromArgb(90, 16, 185, 129), 1.2f))
            using (Pen eyeOuterPen = new Pen(Color.FromArgb(16, 185, 129), 2.4f))
            using (Pen eyeInnerPen = new Pen(Color.FromArgb(52, 211, 153), 2.0f))
            {
                g.FillRectangle(emeraldBr, 0, 0, Width, 5);
                g.DrawRectangle(borderPen, 0, 0, Width - 1, Height - 1);

                g.FillRectangle(boxBg, 22, 24, 38, 38);
                g.DrawRectangle(boxPen, 22, 24, 38, 38);
                float mcx = 41f;
                float mcy = 43f;
                using (GraphicsPath ep = new GraphicsPath())
                {
                    ep.AddBezier(mcx - 13f, mcy, mcx - 6f, mcy - 10f, mcx + 6f, mcy - 10f, mcx + 13f, mcy);
                    ep.AddBezier(mcx + 13f, mcy, mcx + 6f, mcy + 10f, mcx - 6f, mcy + 10f, mcx - 13f, mcy);
                    g.DrawPath(eyeOuterPen, ep);
                }
                g.DrawEllipse(eyeInnerPen, mcx - 6.5f, mcy - 6.5f, 13f, 13f);
                g.FillEllipse(brightBr, mcx - 2.6f, mcy - 2.6f, 5.2f, 5.2f);
                g.FillEllipse(glowBr, mcx - 1.2f, mcy - 1.2f, 2.4f, 2.4f);
            }
        };

        Label lblTag = new Label();
        lblTag.Text = "vDesk • ACESSO REMOTO";
        lblTag.ForeColor = Color.FromArgb(52, 211, 153);
        lblTag.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
        lblTag.AutoSize = true;
        lblTag.Location = new Point(72, 23);
        Controls.Add(lblTag);

        Label lblTitle = new Label();
        lblTitle.Text = "Solicitação de Acesso Remoto";
        lblTitle.ForeColor = Color.FromArgb(244, 246, 250);
        lblTitle.Font = new Font("Segoe UI", 13f, FontStyle.Bold);
        lblTitle.AutoSize = true;
        lblTitle.Location = new Point(72, 41);
        Controls.Add(lblTitle);

        Label lblBody = new Label();
        lblBody.Text = "O administrador " + adminName + " solicita permissão para visualizar e controlar este computador (" + hostName + ").";
        lblBody.ForeColor = Color.FromArgb(182, 190, 205);
        lblBody.Font = new Font("Segoe UI", 9.5f);
        lblBody.AutoSize = false;
        lblBody.Width = 404;
        lblBody.Height = 58;
        lblBody.Location = new Point(22, 82);
        Controls.Add(lblBody);

        lblCountdown = new Label();
        lblCountdown.Text = "Recusa automática em " + secondsLeft + "s se não houver resposta.";
        lblCountdown.ForeColor = Color.FromArgb(148, 163, 184);
        lblCountdown.Font = new Font("Segoe UI", 8.5f);
        lblCountdown.AutoSize = true;
        lblCountdown.Location = new Point(22, 146);
        Controls.Add(lblCountdown);

        Button btnDeny = new Button();
        btnDeny.Text = "Recusar";
        btnDeny.BackColor = Color.FromArgb(32, 38, 49);
        btnDeny.ForeColor = Color.FromArgb(229, 231, 235);
        btnDeny.FlatStyle = FlatStyle.Flat;
        btnDeny.FlatAppearance.BorderSize = 1;
        btnDeny.FlatAppearance.BorderColor = Color.FromArgb(63, 72, 92);
        btnDeny.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
        btnDeny.Width = 138;
        btnDeny.Height = 40;
        btnDeny.Location = new Point(22, 186);
        btnDeny.Cursor = Cursors.Hand;
        btnDeny.Click += delegate { FinishWith("DENY"); };
        Controls.Add(btnDeny);

        Button btnAllow = new Button();
        btnAllow.Text = "Permitir Acesso";
        btnAllow.BackColor = Color.FromArgb(16, 185, 129);
        btnAllow.ForeColor = Color.White;
        btnAllow.FlatStyle = FlatStyle.Flat;
        btnAllow.FlatAppearance.BorderSize = 0;
        btnAllow.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
        btnAllow.Width = 252;
        btnAllow.Height = 40;
        btnAllow.Location = new Point(174, 186);
        btnAllow.Cursor = Cursors.Hand;
        btnAllow.Click += delegate { FinishWith("ALLOW"); };
        Controls.Add(btnAllow);

        AcceptButton = btnAllow;
        CancelButton = btnDeny;

        countdownTimer = new System.Windows.Forms.Timer();
        countdownTimer.Interval = 1000;
        countdownTimer.Tick += delegate
        {
            secondsLeft--;
            if (secondsLeft <= 0)
            {
                FinishWith("TIMEOUT");
                return;
            }
            lblCountdown.Text = "Recusa automática em " + secondsLeft + "s se não houver resposta.";
            try
            {
                if (IsHandleCreated)
                {
                    SetWindowPos(Handle, HWND_TOPMOST, Left, Top, Width, Height, 0x0040 | 0x0001 | 0x0002);
                }
            }
            catch { }
        };
        countdownTimer.Start();

        FormClosing += delegate
        {
            if (countdownTimer != null) countdownTimer.Stop();
            if (!decided)
            {
                resultCode = "DENY";
                decided = true;
            }
        };
    }

    public void FinishWith(string code)
    {
        if (decided) return;
        decided = true;
        resultCode = code;
        if (countdownTimer != null) countdownTimer.Stop();
        Close();
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        string adminName = "Administrador";
        string hostName = Environment.MachineName;
        if (args != null && args.Length >= 1 && !string.IsNullOrWhiteSpace(args[0]))
        {
            try { adminName = Encoding.UTF8.GetString(Convert.FromBase64String(args[0])); } catch { adminName = args[0]; }
        }
        if (args != null && args.Length >= 2 && !string.IsNullOrWhiteSpace(args[1]))
        {
            try { hostName = Encoding.UTF8.GetString(Convert.FromBase64String(args[1])); } catch { hostName = args[1]; }
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        ConsentDialogForm form = new ConsentDialogForm(adminName, hostName);
        Thread stdinThread = new Thread(delegate()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (line.Trim().Equals("CANCEL", StringComparison.OrdinalIgnoreCase))
                    {
                        if (!form.IsDisposed && form.IsHandleCreated)
                        {
                            form.BeginInvoke((MethodInvoker)delegate { form.FinishWith("CANCEL"); });
                        }
                        break;
                    }
                }
            }
            catch { }
        });
        stdinThread.IsBackground = true;
        stdinThread.Start();

        Application.Run(form);
        Console.Out.WriteLine(form.ResultCode);
        Console.Out.Flush();
        return form.ResultCode == "ALLOW" ? 0 : 1;
    }
}
`;

const NATIVE_TRAY_CS = `
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

internal class TrayIdForm : Form
{
    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    private bool allowWindowVisible = false;
    private bool forceExiting = false;
    private string currentCode = "";
    private string currentStatus = "connecting";
    private string currentAdmin = "";
    private NotifyIcon trayIcon;
    private ToolStripMenuItem menuHeaderItem;
    private ToolStripMenuItem menuCopyItem;
    private Icon appIcon;
    private Label lblIdValue;
    private Label lblStatusText;
    private Label lblHostInfo;
    private Button btnCopy;
    private Panel pnlStatusDot;

    public TrayIdForm(string initialCode, bool startHidden)
    {
        allowWindowVisible = !startHidden;
        currentCode = NormalizeDigits(initialCode);

        Text = "vDesk — Meu ID de Acesso";
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        Width = 420;
        Height = 278;
        BackColor = Color.FromArgb(14, 17, 23);
        ForeColor = Color.FromArgb(243, 244, 246);
        Font = new Font("Segoe UI", 9.5f);
        DoubleBuffered = true;
        ShowInTaskbar = !startHidden;

        appIcon = CreateEmeraldEyeIcon();
        if (appIcon != null) Icon = appIcon;

        Paint += delegate(object s, PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (SolidBrush emeraldBr = new SolidBrush(Color.FromArgb(16, 185, 129)))
            using (SolidBrush brightBr = new SolidBrush(Color.FromArgb(52, 211, 153)))
            using (SolidBrush boxBg = new SolidBrush(Color.FromArgb(11, 20, 17)))
            using (Pen boxPen = new Pen(Color.FromArgb(90, 16, 185, 129), 1.2f))
            using (Pen eyeOuter = new Pen(Color.FromArgb(16, 185, 129), 2.2f))
            using (Pen eyeInner = new Pen(Color.FromArgb(52, 211, 153), 1.8f))
            {
                g.FillRectangle(emeraldBr, 0, 0, ClientSize.Width, 4);
                g.FillRectangle(boxBg, 22, 20, 34, 34);
                g.DrawRectangle(boxPen, 22, 20, 34, 34);
                float cx = 39f;
                float cy = 37f;
                using (GraphicsPath ep = new GraphicsPath())
                {
                    ep.AddBezier(cx - 11f, cy, cx - 5f, cy - 8f, cx + 5f, cy - 8f, cx + 11f, cy);
                    ep.AddBezier(cx + 11f, cy, cx + 5f, cy + 8f, cx - 5f, cy + 8f, cx - 11f, cy);
                    g.DrawPath(eyeOuter, ep);
                }
                g.DrawEllipse(eyeInner, cx - 5.5f, cy - 5.5f, 11f, 11f);
                g.FillEllipse(brightBr, cx - 2.2f, cy - 2.2f, 4.4f, 4.4f);
            }
        };

        Label lblHeader = new Label();
        lblHeader.Text = "Este Computador";
        lblHeader.ForeColor = Color.FromArgb(243, 244, 246);
        lblHeader.Font = new Font("Segoe UI", 12.5f, FontStyle.Bold);
        lblHeader.AutoSize = true;
        lblHeader.Location = new Point(68, 17);
        Controls.Add(lblHeader);

        lblHostInfo = new Label();
        lblHostInfo.Text = Environment.MachineName + " · Informe este ID ao técnico";
        lblHostInfo.ForeColor = Color.FromArgb(156, 163, 175);
        lblHostInfo.Font = new Font("Segoe UI", 8.5f);
        lblHostInfo.AutoSize = true;
        lblHostInfo.Location = new Point(68, 39);
        Controls.Add(lblHostInfo);

        Panel idBox = new Panel();
        idBox.BackColor = Color.FromArgb(19, 23, 31);
        idBox.Location = new Point(22, 74);
        idBox.Width = 360;
        idBox.Height = 86;
        idBox.Paint += delegate(object s, PaintEventArgs e)
        {
            using (Pen bp = new Pen(Color.FromArgb(38, 46, 61)))
            {
                e.Graphics.DrawRectangle(bp, 0, 0, idBox.Width - 1, idBox.Height - 1);
            }
        };
        Controls.Add(idBox);

        Label lblCaption = new Label();
        lblCaption.Text = "SEU ID DE ACESSO VDESK";
        lblCaption.ForeColor = Color.FromArgb(52, 211, 153);
        lblCaption.Font = new Font("Segoe UI", 7.5f, FontStyle.Bold);
        lblCaption.AutoSize = true;
        lblCaption.Location = new Point(16, 12);
        idBox.Controls.Add(lblCaption);

        lblIdValue = new Label();
        lblIdValue.Text = FormatCodeOrPlaceholder(currentCode);
        lblIdValue.ForeColor = Color.White;
        lblIdValue.Font = new Font("Consolas", 23f, FontStyle.Bold);
        lblIdValue.AutoSize = false;
        lblIdValue.Width = 328;
        lblIdValue.Height = 42;
        lblIdValue.Location = new Point(14, 30);
        idBox.Controls.Add(lblIdValue);

        pnlStatusDot = new Panel();
        pnlStatusDot.Width = 10;
        pnlStatusDot.Height = 10;
        pnlStatusDot.Location = new Point(24, 178);
        pnlStatusDot.BackColor = Color.FromArgb(245, 158, 11);
        Controls.Add(pnlStatusDot);

        lblStatusText = new Label();
        lblStatusText.Text = "Conectando ao servidor vDesk...";
        lblStatusText.ForeColor = Color.FromArgb(209, 213, 219);
        lblStatusText.Font = new Font("Segoe UI", 9f);
        lblStatusText.AutoSize = false;
        lblStatusText.Width = 340;
        lblStatusText.Height = 20;
        lblStatusText.Location = new Point(40, 174);
        Controls.Add(lblStatusText);

        btnCopy = new Button();
        btnCopy.Text = "Copiar ID";
        btnCopy.BackColor = Color.FromArgb(16, 185, 129);
        btnCopy.ForeColor = Color.White;
        btnCopy.FlatStyle = FlatStyle.Flat;
        btnCopy.FlatAppearance.BorderSize = 0;
        btnCopy.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
        btnCopy.Width = 214;
        btnCopy.Height = 36;
        btnCopy.Location = new Point(22, 204);
        btnCopy.Cursor = Cursors.Hand;
        btnCopy.Click += delegate { CopyCurrentIdToClipboard(); };
        Controls.Add(btnCopy);

        Button btnHide = new Button();
        btnHide.Text = "Minimizar";
        btnHide.BackColor = Color.FromArgb(30, 35, 46);
        btnHide.ForeColor = Color.FromArgb(209, 213, 219);
        btnHide.FlatStyle = FlatStyle.Flat;
        btnHide.FlatAppearance.BorderSize = 1;
        btnHide.FlatAppearance.BorderColor = Color.FromArgb(52, 60, 76);
        btnHide.Font = new Font("Segoe UI", 9f);
        btnHide.Width = 136;
        btnHide.Height = 36;
        btnHide.Location = new Point(246, 204);
        btnHide.Cursor = Cursors.Hand;
        btnHide.Click += delegate { HideToTray(); };
        Controls.Add(btnHide);

        ContextMenuStrip menu = new ContextMenuStrip();
        menuHeaderItem = new ToolStripMenuItem("vDesk · ID: " + FormatCodeOrPlaceholder(currentCode));
        menuHeaderItem.Enabled = false;
        menuCopyItem = new ToolStripMenuItem("Copiar Meu ID");
        menuCopyItem.Click += delegate { CopyCurrentIdToClipboard(); };
        ToolStripMenuItem menuOpenItem = new ToolStripMenuItem("Abrir Meu ID vDesk");
        menuOpenItem.Click += delegate { ShowPanel(); };
        menu.Items.Add(menuHeaderItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(menuOpenItem);
        menu.Items.Add(menuCopyItem);

        trayIcon = new NotifyIcon();
        if (appIcon != null) trayIcon.Icon = appIcon;
        trayIcon.ContextMenuStrip = menu;
        trayIcon.Visible = true;
        trayIcon.MouseClick += delegate(object s, MouseEventArgs me)
        {
            if (me.Button == MouseButtons.Left) ShowPanel();
        };
        trayIcon.DoubleClick += delegate { ShowPanel(); };

        // Force handle creation even when starting hidden so BeginInvoke always works
        IntPtr unusedHandle = Handle;
        RefreshLabels();

        FormClosing += delegate(object s, FormClosingEventArgs e)
        {
            if (!forceExiting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToTray();
            }
        };
    }

    protected override void SetVisibleCore(bool value)
    {
        if (!allowWindowVisible)
        {
            value = false;
            if (!IsHandleCreated) CreateHandle();
        }
        base.SetVisibleCore(value);
    }

    public void ShowPanel()
    {
        if (IsDisposed) return;
        allowWindowVisible = true;
        ShowInTaskbar = true;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        BringToFront();
    }

    private void HideToTray()
    {
        allowWindowVisible = false;
        ShowInTaskbar = false;
        Hide();
    }

    public void UpdateCode(string code)
    {
        string digits = NormalizeDigits(code);
        if (digits.Length == 9) currentCode = digits;
        RefreshLabels();
    }

    public void UpdateStatus(string status, string admin)
    {
        currentStatus = string.IsNullOrEmpty(status) ? "connecting" : status;
        currentAdmin = admin ?? "";
        RefreshLabels();
    }

    public void ForceClose()
    {
        forceExiting = true;
        try { if (trayIcon != null) { trayIcon.Visible = false; trayIcon.Dispose(); } } catch { }
        try { if (appIcon != null) appIcon.Dispose(); } catch { }
        Close();
    }

    private void CopyCurrentIdToClipboard()
    {
        string text = FormatCodeOrPlaceholder(currentCode);
        if (string.IsNullOrEmpty(currentCode)) return;
        try
        {
            Clipboard.SetText(text);
            btnCopy.Text = "ID Copiado!";
            System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
            t.Interval = 1800;
            t.Tick += delegate
            {
                t.Stop();
                t.Dispose();
                if (!IsDisposed) btnCopy.Text = "Copiar ID";
            };
            t.Start();
        }
        catch { }
    }

    private void RefreshLabels()
    {
        if (IsDisposed) return;
        string fmt = FormatCodeOrPlaceholder(currentCode);
        if (lblIdValue != null) lblIdValue.Text = fmt;
        if (btnCopy != null) btnCopy.Enabled = (currentCode.Length == 9);
        if (menuHeaderItem != null) menuHeaderItem.Text = "vDesk · ID: " + fmt;
        if (menuCopyItem != null) menuCopyItem.Enabled = (currentCode.Length == 9);

        string stMsg = "Conectando ao servidor vDesk...";
        Color dot = Color.FromArgb(245, 158, 11);
        string tipStatus = "Conectando";
        if (currentStatus == "online")
        {
            stMsg = "Pronto para conexão (Online)";
            dot = Color.FromArgb(16, 185, 129);
            tipStatus = "Online";
        }
        else if (currentStatus == "session")
        {
            stMsg = string.IsNullOrEmpty(currentAdmin) ? "Em sessão remota ativa" : ("Sessão ativa com " + currentAdmin);
            dot = Color.FromArgb(245, 158, 11);
            tipStatus = "Em sessão";
        }

        if (lblStatusText != null) lblStatusText.Text = stMsg;
        if (pnlStatusDot != null) pnlStatusDot.BackColor = dot;
        if (trayIcon != null)
        {
            string tip = currentCode.Length == 9
                ? ("vDesk · ID: " + fmt + " (" + tipStatus + ")")
                : ("vDesk (" + tipStatus + ")");
            if (tip.Length > 63) tip = tip.Substring(0, 63);
            trayIcon.Text = tip;
        }
    }

    private static string NormalizeDigits(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.Length; i++)
        {
            if (raw[i] >= '0' && raw[i] <= '9') sb.Append(raw[i]);
        }
        return sb.ToString();
    }

    private static string FormatCodeOrPlaceholder(string digits)
    {
        if (digits != null && digits.Length == 9)
        {
            return digits.Substring(0, 3) + " " + digits.Substring(3, 3) + " " + digits.Substring(6, 3);
        }
        return "--- --- ---";
    }

    private static Icon CreateEmeraldEyeIcon()
    {
        try
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(14, 24, 20)))
                using (Pen border = new Pen(Color.FromArgb(16, 185, 129), 1.6f))
                using (Pen eyeOuter = new Pen(Color.FromArgb(52, 211, 153), 2.2f))
                using (SolidBrush iris = new SolidBrush(Color.FromArgb(16, 185, 129)))
                using (SolidBrush pupil = new SolidBrush(Color.FromArgb(209, 250, 229)))
                {
                    g.FillRectangle(bg, 1, 1, 30, 30);
                    g.DrawRectangle(border, 1, 1, 29, 29);
                    using (GraphicsPath ep = new GraphicsPath())
                    {
                        ep.AddBezier(5f, 16f, 11f, 8f, 21f, 8f, 27f, 16f);
                        ep.AddBezier(27f, 16f, 21f, 24f, 11f, 24f, 5f, 16f);
                        g.DrawPath(eyeOuter, ep);
                    }
                    g.FillEllipse(iris, 11f, 11f, 10f, 10f);
                    g.FillEllipse(pupil, 14f, 14f, 4f, 4f);
                }
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (Icon tmp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)tmp.Clone();
                    }
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }
        catch
        {
            return null;
        }
    }

    private static string ReadSavedCodeNearby()
    {
        try
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string[] candidates = new string[]
            {
                Path.Combine(exeDir, "data", ".agent-access-code"),
                Path.Combine(exeDir, "..", "data", ".agent-access-code"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "vDesk", "Estacao", "data", ".agent-access-code")
            };
            foreach (string p in candidates)
            {
                if (File.Exists(p))
                {
                    string txt = File.ReadAllText(p, Encoding.UTF8);
                    string d = NormalizeDigits(txt);
                    if (d.Length == 9) return d;
                }
            }
        }
        catch { }
        return "";
    }

    [STAThread]
    private static int Main(string[] args)
    {
        try { SetProcessDPIAware(); } catch { }
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        bool startHidden = false;
        bool askShow = false;
        string initialCode = "";
        if (args != null)
        {
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? "";
                if (a.Equals("--hidden", StringComparison.OrdinalIgnoreCase)) startHidden = true;
                else if (a.Equals("--show", StringComparison.OrdinalIgnoreCase)) askShow = true;
                else if (NormalizeDigits(a).Length == 9) initialCode = NormalizeDigits(a);
            }
        }
        if (string.IsNullOrEmpty(initialCode)) initialCode = ReadSavedCodeNearby();

        bool createdNew = false;
        using (Mutex mtx = new Mutex(true, "Local\\\\vDeskStationTrayMutex", out createdNew))
        using (EventWaitHandle showEvt = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\\\vDeskStationTrayShowEvent"))
        {
            if (!createdNew)
            {
                if (askShow || !startHidden)
                {
                    try { showEvt.Set(); } catch { }
                }
                return 0;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            TrayIdForm form = new TrayIdForm(initialCode, startHidden && !askShow);

            Thread showWaitThread = new Thread(delegate()
            {
                try
                {
                    while (!form.IsDisposed)
                    {
                        if (showEvt.WaitOne(1000))
                        {
                            if (!form.IsDisposed && form.IsHandleCreated)
                            {
                                form.BeginInvoke((MethodInvoker)delegate
                                {
                                    string latest = ReadSavedCodeNearby();
                                    if (!string.IsNullOrEmpty(latest)) form.UpdateCode(latest);
                                    form.ShowPanel();
                                });
                            }
                        }
                    }
                }
                catch { }
            });
            showWaitThread.IsBackground = true;
            showWaitThread.Start();

            if (startHidden)
            {
                Thread stdinThread = new Thread(delegate()
                {
                    try
                    {
                        string line;
                        while ((line = Console.In.ReadLine()) != null)
                        {
                            string t = line.Trim();
                            if (t.Equals("STOP", StringComparison.OrdinalIgnoreCase))
                            {
                                if (!form.IsDisposed && form.IsHandleCreated)
                                {
                                    form.BeginInvoke((MethodInvoker)delegate { form.ForceClose(); });
                                }
                                break;
                            }
                            else if (t.Equals("SHOW", StringComparison.OrdinalIgnoreCase))
                            {
                                if (!form.IsDisposed && form.IsHandleCreated)
                                {
                                    form.BeginInvoke((MethodInvoker)delegate { form.ShowPanel(); });
                                }
                            }
                            else if (t.StartsWith("ID ", StringComparison.OrdinalIgnoreCase))
                            {
                                string c = t.Substring(3).Trim();
                                if (!form.IsDisposed && form.IsHandleCreated)
                                {
                                    form.BeginInvoke((MethodInvoker)delegate { form.UpdateCode(c); });
                                }
                            }
                            else if (t.StartsWith("STATUS ", StringComparison.OrdinalIgnoreCase))
                            {
                                string rest = t.Substring(7).Trim();
                                int sp = rest.IndexOf(' ');
                                string st = sp >= 0 ? rest.Substring(0, sp) : rest;
                                string adm = sp >= 0 ? rest.Substring(sp + 1).Trim() : "";
                                if (!form.IsDisposed && form.IsHandleCreated)
                                {
                                    form.BeginInvoke((MethodInvoker)delegate { form.UpdateStatus(st, adm); });
                                }
                            }
                        }
                    }
                    catch { }
                });
                stdinThread.IsBackground = true;
                stdinThread.Start();
            }

            Application.Run(form);
        }
        return 0;
    }
}
`;

export interface CaptureDirtyRect {
  rectX: number;
  rectY: number;
  rectW: number;
  rectH: number;
  jpegBuffer: Buffer;
}

export interface CaptureFrameResult {
  unchanged?: boolean;
  width: number;
  height: number;
  rectX?: number;
  rectY?: number;
  rectW?: number;
  rectH?: number;
  jpegBuffer?: Buffer;
  rects?: CaptureDirtyRect[];
}

function findCscExe(): string | null {
  const cscCandidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  return cscCandidates.find((p) => fs.existsSync(p)) || null;
}

function ensureCompiledHelper(
  exeName: string,
  csName: string,
  source: string,
  refs: string[],
  extraArgs: string[] = []
): string | null {
  const desiredSource = source.trim();
  const hash = crypto.createHash('sha1').update(desiredSource + '|' + extraArgs.join(',')).digest('hex').slice(0, 8);
  const parsed = path.parse(exeName);
  const versionedExeName = `${parsed.name}-${hash}${parsed.ext}`;
  const candidateDirs = [
    path.dirname(resolveWindowsScript(versionedExeName)),
    path.join(os.tmpdir(), 'vdesk-helpers'),
  ];

  for (const dir of candidateDirs) {
    const exeOut = path.join(dir, versionedExeName);
    if (fs.existsSync(exeOut)) {
      return exeOut;
    }
  }

  const csc = findCscExe();
  if (!csc) return null;

  for (const dir of candidateDirs) {
    const exeOut = path.join(dir, versionedExeName);
    const csOut = path.join(dir, csName);
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(csOut, desiredSource, 'utf8');
      execFileSync(
        csc,
        ['/nologo', '/optimize+', ...extraArgs, '/target:exe', `/out:${exeOut}`, ...refs.map((r) => `/reference:${r}`), csOut],
        { timeout: 30000, windowsHide: true, encoding: 'utf8' }
      );
      if (fs.existsSync(exeOut)) {
        // Compile succeeded: only now remove older versioned helpers.
        try {
          for (const f of fs.readdirSync(dir)) {
            if (f.startsWith(`${parsed.name}-`) && f.endsWith('.exe') && f !== versionedExeName) {
              try { fs.unlinkSync(path.join(dir, f)); } catch { /* in use */ }
            }
          }
        } catch { /* ignore */ }
        return exeOut;
      }
    } catch (err) {
      const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
      const detail = String(e.stderr || e.stdout || e.message || err).trim().slice(0, 400);
      logAgent('WARN', `csc compile failed for ${exeName} in ${dir}: ${detail}`);
    }
  }

  // Compile failed: fall back to a previous versioned helper instead of
  // leaving the station with no native capture at all.
  for (const dir of candidateDirs) {
    try {
      const previous = fs.readdirSync(dir)
        .filter((f) => f.startsWith(`${parsed.name}-`) && f.endsWith('.exe'))
        .sort()
        .pop();
      if (previous) return path.join(dir, previous);
    } catch { /* ignore */ }
  }
  const legacyExe = resolveWindowsScript(exeName);
  if (fs.existsSync(legacyExe)) return legacyExe;
  return null;
}

// Persistent Windows Screen Capture Daemon (native binary .NET helper with PowerShell fallback)
class WindowsCaptureDaemon {
  private proc: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private isNativeBinary = false;
  private captureEngine: 'dxgi' | 'gdi' | 'ps1' = 'gdi';
  private lastCapMs = 0;
  private cursorSuppressed = false;
  private stderrBuf = '';
  private rxBuf: Buffer = Buffer.alloc(0);
  private ready = false;
  private readyWaiters: Array<(ok: boolean) => void> = [];
  private activeWaiter: ((frame: CaptureFrameResult | null) => void) | null = null;
  private activeLock: Promise<CaptureFrameResult | null> | null = null;
  private nativeExePath: string | null = null;
  private compiledChecked = false;
  private consecutiveNativeFailures = 0;
  private consecutiveRuntimeNulls = 0;
  private forcePsFallbackUntil = 0;
  private lastFallbackReason = '';

  getMode(): 'dxgi' | 'gdi' | 'ps1' {
    return this.isNativeBinary ? this.captureEngine : 'ps1';
  }

  getLastCapMs(): number {
    return this.lastCapMs;
  }

  isCursorSuppressed(): boolean {
    return this.isNativeBinary && this.cursorSuppressed;
  }

  getLastFallbackReason(): string {
    return this.lastFallbackReason;
  }

  private ensureNativeCaptureExe(): string | null {
    if (this.compiledChecked) return this.nativeExePath;
    this.compiledChecked = true;
    this.nativeExePath = getCaptureExePath();
    if (!this.nativeExePath) {
      this.lastFallbackReason = 'csc_compile_or_lookup_failed';
      logAgent('WARN', 'vdesk-capture.exe compilation/lookup returned null, will use PowerShell fallback');
    }
    return this.nativeExePath;
  }

  private drainBinaryStdout(): void {
    if (!this.ready) {
      if (this.rxBuf.length < 4) return;
      if (
        this.rxBuf[0] === 0x52 &&
        this.rxBuf[1] === 0x44 &&
        this.rxBuf[2] === 0x59 &&
        this.rxBuf[3] === 0x00
      ) {
        this.rxBuf = this.rxBuf.subarray(4);
        this.ready = true;
        this.consecutiveNativeFailures = 0;
        while (this.readyWaiters.length > 0) {
          this.readyWaiters.shift()?.(true);
        }
      } else {
        // Fallback resync if unexpected byte
        const idx = this.rxBuf.indexOf(Buffer.from([0x52, 0x44, 0x59, 0x00]));
        if (idx >= 0) {
          this.rxBuf = this.rxBuf.subarray(idx + 4);
          this.ready = true;
          this.consecutiveNativeFailures = 0;
          while (this.readyWaiters.length > 0) {
            this.readyWaiters.shift()?.(true);
          }
        } else {
          return;
        }
      }
    }

    while (this.rxBuf.length >= 4) {
      const len = this.rxBuf.readInt32LE(0);
      if (len === 0) {
        this.rxBuf = this.rxBuf.subarray(4);
        const cb = this.activeWaiter;
        this.activeWaiter = null;
        cb?.({ unchanged: true, width: 0, height: 0 });
        continue;
      }
      if (len === -2) {
        if (this.rxBuf.length < 16) return;
        const count = this.rxBuf.readInt32LE(4);
        const width = this.rxBuf.readInt32LE(8);
        const height = this.rxBuf.readInt32LE(12);
        if (count <= 0 || count > 32) {
          this.rxBuf = this.rxBuf.subarray(4);
          const cb = this.activeWaiter;
          this.activeWaiter = null;
          cb?.(null);
          continue;
        }
        let off = 16;
        const rects: CaptureDirtyRect[] = [];
        let incomplete = false;
        let corrupt = false;
        for (let i = 0; i < count; i++) {
          if (this.rxBuf.length < off + 20) {
            incomplete = true;
            break;
          }
          const jlen = this.rxBuf.readInt32LE(off);
          if (jlen <= 0 || jlen > 16 * 1024 * 1024) {
            corrupt = true;
            break;
          }
          if (this.rxBuf.length < off + 20 + jlen) {
            incomplete = true;
            break;
          }
          rects.push({
            rectX: this.rxBuf.readInt32LE(off + 4),
            rectY: this.rxBuf.readInt32LE(off + 8),
            rectW: this.rxBuf.readInt32LE(off + 12),
            rectH: this.rxBuf.readInt32LE(off + 16),
            jpegBuffer: Buffer.from(this.rxBuf.subarray(off + 20, off + 20 + jlen)),
          });
          off += 20 + jlen;
        }
        if (incomplete) return;
        if (corrupt || rects.length === 0) {
          this.rxBuf = this.rxBuf.subarray(4);
          const cb = this.activeWaiter;
          this.activeWaiter = null;
          cb?.(null);
          continue;
        }
        this.rxBuf = this.rxBuf.subarray(off);
        const cb = this.activeWaiter;
        this.activeWaiter = null;
        cb?.({ width, height, rects });
        continue;
      }
      if (len < 0 || len > 16 * 1024 * 1024) {
        this.rxBuf = this.rxBuf.subarray(4);
        const cb = this.activeWaiter;
        this.activeWaiter = null;
        cb?.(null);
        continue;
      }
      const totalNeeded = 28 + len;
      if (this.rxBuf.length < totalNeeded) {
        return;
      }
      const width = this.rxBuf.readInt32LE(4);
      const height = this.rxBuf.readInt32LE(8);
      const rectX = this.rxBuf.readInt32LE(12);
      const rectY = this.rxBuf.readInt32LE(16);
      const rectW = this.rxBuf.readInt32LE(20);
      const rectH = this.rxBuf.readInt32LE(24);
      const jpegBuffer = Buffer.from(this.rxBuf.subarray(28, totalNeeded));
      this.rxBuf = this.rxBuf.subarray(totalNeeded);
      const cb = this.activeWaiter;
      this.activeWaiter = null;
      cb?.({ width, height, rectX, rectY, rectW, rectH, jpegBuffer });
    }
  }

  private ensureStarted(): Promise<boolean> {
    if (process.platform !== 'win32') return Promise.resolve(false);
    if (this.proc && !this.proc.killed && this.proc.stdin?.writable && this.ready) {
      return Promise.resolve(true);
    }

    if (!this.proc || this.proc.killed || !this.proc.stdin?.writable) {
      this.ready = false;
      this.rxBuf = Buffer.alloc(0);
      const nativeExe = this.ensureNativeCaptureExe();
      const scriptPath = resolveWindowsScript('screen-capture.ps1');
      const useNative = Boolean(nativeExe) && (Date.now() >= this.forcePsFallbackUntil || !fs.existsSync(scriptPath));

      let spawnedProc: ChildProcess;
      if (useNative && nativeExe) {
        this.isNativeBinary = true;
        spawnedProc = spawn(nativeExe, [], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env },
        });
        this.proc = spawnedProc;
        if (process.env.VDESK_FORCE_GDI === '1') {
          this.captureEngine = 'gdi';
          this.lastFallbackReason = 'forced_by_env';
          logAgent('INFO', '[capture-native] VDESK_FORCE_GDI=1 set — forcing GDI capture fallback');
        }
        spawnedProc.stdin?.on('error', () => {
          if (this.proc === spawnedProc) this.dispose();
        });
        this.stderrBuf = '';
        spawnedProc.stderr?.on('data', (chunk: Buffer) => {
          this.stderrBuf += chunk.toString('utf8');
          const lines = this.stderrBuf.split(/\r?\n/);
          this.stderrBuf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const text = rawLine.trim();
            if (!text) continue;
            if (text === 'MODE:dxgi') {
              const prev = this.captureEngine;
              this.captureEngine = 'dxgi';
              this.lastFallbackReason = '';
              if (prev !== 'dxgi') logAgent('INFO', '[capture-native] Active capture engine: DXGI Desktop Duplication');
            } else if (text.startsWith('MODE:gdi')) {
              const match = /reason=([^\s]+)/.exec(text);
              const reason = match ? match[1] : 'fallback';
              const prev = this.captureEngine;
              this.captureEngine = 'gdi';
              this.lastFallbackReason = reason;
              if (prev !== 'gdi' || reason === 'forced_by_env') {
                logAgent('INFO', `[capture-native] Active capture engine: GDI fallback (reason=${reason})`);
              }
            } else if (text === 'CURSOR:hidden') {
              if (!this.cursorSuppressed) {
                this.cursorSuppressed = true;
                logAgent('INFO', '[capture-native] Remote cursor suppressed for local predictive cursor');
              }
            } else if (text === 'CURSOR:embedded') {
              if (this.cursorSuppressed) {
                this.cursorSuppressed = false;
                logAgent('INFO', '[capture-native] Remote cursor embedded in frames');
              }
            } else if (text.startsWith('CAPMS:')) {
              const ms = Number(text.slice(6));
              if (Number.isFinite(ms) && ms >= 0) {
                this.lastCapMs = Math.round(ms * 10) / 10;
              }
            } else {
              logAgent('WARN', `[capture-native] ${text}`);
            }
          }
        });
        if (spawnedProc.stdout) {
          spawnedProc.stdout.on('data', (chunk: Buffer) => {
            if (this.proc !== spawnedProc) return;
            this.rxBuf = this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk]);
            this.drainBinaryStdout();
          });
        }
      } else if (fs.existsSync(scriptPath)) {
        this.isNativeBinary = false;
        spawnedProc = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Daemon'],
          {
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          }
        );
        this.proc = spawnedProc;
        spawnedProc.stdin?.on('error', () => {
          if (this.proc === spawnedProc) this.dispose();
        });
        spawnedProc.stderr?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text) logAgent('WARN', `[capture-ps] ${text}`);
        });
        if (spawnedProc.stdout) {
          const rl = readline.createInterface({ input: spawnedProc.stdout });
          this.rl = rl;
          rl.on('line', (line) => {
            if (this.proc !== spawnedProc) return;
            const trimmed = line.trim();
            if (!trimmed) return;
            if (trimmed === 'READY') {
              this.ready = true;
              while (this.readyWaiters.length > 0) this.readyWaiters.shift()?.(true);
              return;
            }
            if (!this.ready) {
              this.ready = true;
              while (this.readyWaiters.length > 0) this.readyWaiters.shift()?.(true);
            }
            const cb = this.activeWaiter;
            this.activeWaiter = null;
            if (!cb) return;
            if (trimmed.startsWith('OK:')) {
              const payload = trimmed.slice(3).trim();
              const colonIdx = payload.indexOf(':');
              if (colonIdx > 0 && /^\d+x\d+$/.test(payload.slice(0, colonIdx))) {
                const [wStr, hStr] = payload.slice(0, colonIdx).split('x');
                const b64 = payload.slice(colonIdx + 1).trim();
                cb(b64 ? { width: Number(wStr) || 1920, height: Number(hStr) || 1080, jpegBuffer: Buffer.from(b64, 'base64') } : null);
              } else {
                cb(payload ? { width: 1920, height: 1080, jpegBuffer: Buffer.from(payload, 'base64') } : null);
              }
            } else if (trimmed.startsWith('ERR:')) {
              logAgent('WARN', `[capture-ps] ${trimmed}`);
              cb(null);
            } else {
              cb({ width: 1920, height: 1080, jpegBuffer: Buffer.from(trimmed, 'base64') });
            }
          });
        }
      } else {
        return Promise.resolve(false);
      }

      spawnedProc.on('error', (err) => {
        logAgent('ERROR', `Capture daemon process error: ${err.message}`);
        if (this.proc === spawnedProc) this.dispose();
      });

      spawnedProc.on('exit', (code) => {
        if (this.proc !== spawnedProc) return;
        const wasReady = this.ready;
        const wasNative = this.isNativeBinary;
        this.proc = null;
        this.ready = false;
        this.rxBuf = Buffer.alloc(0);
        this.rl?.close();
        this.rl = null;
        if (wasNative && !wasReady) {
          this.consecutiveNativeFailures++;
          logAgent('WARN', `Native capture daemon exited before ready (code=${code}, streak=${this.consecutiveNativeFailures})`);
          if (this.consecutiveNativeFailures >= 2) {
            this.forcePsFallbackUntil = Date.now() + 60000;
            this.consecutiveNativeFailures = 0;
            this.lastFallbackReason = `native_exit_code_${code}`;
            logAgent('WARN', 'Switching temporarily to PowerShell capture fallback for 60s');
          }
        }
        while (this.readyWaiters.length > 0) {
          this.readyWaiters.shift()?.(false);
        }
        if (this.activeWaiter) {
          const cb = this.activeWaiter;
          this.activeWaiter = null;
          cb(null);
        }
      });
    }

    if (this.ready) return Promise.resolve(true);

    return new Promise((resolve) => {
      let finished = false;
      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          if (!this.ready && this.isNativeBinary) {
            this.consecutiveNativeFailures++;
            if (this.consecutiveNativeFailures >= 2) {
              this.forcePsFallbackUntil = Date.now() + 60000;
              this.consecutiveNativeFailures = 0;
              this.lastFallbackReason = 'native_rdy_timeout';
              logAgent('WARN', 'Native capture timed out waiting for RDY, enabling PowerShell fallback');
            }
            this.dispose();
          }
          resolve(this.ready);
        }
      }, 12000);
      this.readyWaiters.push((ok) => {
        if (!finished) {
          finished = true;
          clearTimeout(timer);
          resolve(ok);
        }
      });
    });
  }

  private async runSingleCapture(
    monitorIndex: number,
    scale: number,
    jpegQ: number,
    forceKeyFrame: boolean,
    allowDirty: boolean,
    hideCursor: boolean
  ): Promise<CaptureFrameResult | null> {
    const started = await this.ensureStarted();
    if (!started || !this.proc || this.proc.killed || !this.proc.stdin?.writable) {
      return null;
    }

    return new Promise((resolve) => {
      let done = false;
      const timeoutMs = this.isNativeBinary ? 4500 : 7500;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          this.activeWaiter = null;
          this.dispose();
          resolve(null);
        }
      }, timeoutMs);

      this.activeWaiter = (res) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(res);
        }
      };

      try {
        const line = this.isNativeBinary
          ? `${monitorIndex} ${scale} ${jpegQ} ${forceKeyFrame ? 1 : 0} ${allowDirty ? 1 : 0} ${hideCursor ? 0 : 1}\n`
          : `${monitorIndex} ${scale} ${jpegQ}\n`;
        this.proc!.stdin!.write(line);
      } catch {
        if (!done) {
          done = true;
          clearTimeout(timer);
          this.activeWaiter = null;
          this.dispose();
          resolve(null);
        }
      }
    });
  }

  async capture(
    monitorIndex: number,
    scale: number,
    jpegQ: number,
    forceKeyFrame: boolean,
    allowDirty: boolean,
    hideCursor = false
  ): Promise<CaptureFrameResult | null> {
    while (this.activeLock) {
      try {
        await this.activeLock;
      } catch {
        // ignore previous failure
      }
    }
    const usedNative = this.isNativeBinary;
    const p = this.runSingleCapture(monitorIndex, scale, jpegQ, forceKeyFrame, allowDirty, hideCursor)
      .then((res) => {
        if (res && (res.unchanged || (res.jpegBuffer && res.jpegBuffer.length > 0) || (res.rects && res.rects.length > 0))) {
          this.consecutiveRuntimeNulls = 0;
        } else if (res === null && (usedNative || this.isNativeBinary)) {
          this.consecutiveRuntimeNulls++;
          if (this.consecutiveRuntimeNulls >= 12) {
            this.forcePsFallbackUntil = Date.now() + 15000;
            this.consecutiveRuntimeNulls = 0;
            this.lastFallbackReason = 'native_runtime_nulls';
            logAgent('WARN', 'Native capture failed 12 times at runtime, switching to PowerShell fallback for 15s');
            this.dispose();
          }
        }
        return res;
      })
      .finally(() => {
        if (this.activeLock === p) {
          this.activeLock = null;
        }
      });
    this.activeLock = p;
    return p;
  }

  dispose(): void {
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    this.rxBuf = Buffer.alloc(0);
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    this.rl = null;
    try {
      proc?.kill();
    } catch {
      // ignore
    }
    if (process.platform === 'win32' && proc?.pid) {
      execFile('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], () => {});
    }
    while (this.readyWaiters.length > 0) {
      this.readyWaiters.shift()?.(false);
    }
    if (this.activeWaiter) {
      const cb = this.activeWaiter;
      this.activeWaiter = null;
      cb(null);
    }
  }
}

// Persistent Windows Input + Clipboard Daemon (native compiled .NET helper with PowerShell fallback)
class WindowsInputDaemon {
  private proc: ChildProcess | null = null;
  private rl: readline.Interface | null = null;
  private isNative = false;
  private nativeExePath: string | null = null;
  private lastCompileAttemptAt = 0;
  private onClipboardRead: ((text: string) => void) | null = null;

  setClipboardHandler(cb: (text: string) => void): void {
    this.onClipboardRead = cb;
  }

  precompile(): void {
    if (process.platform === 'win32') {
      this.ensureNativeInputExe();
    }
  }

  private ensureNativeInputExe(): string | null {
    if (this.nativeExePath) return this.nativeExePath;
    const now = Date.now();
    if (now - this.lastCompileAttemptAt < 15000) return null;
    this.lastCompileAttemptAt = now;
    this.nativeExePath = ensureCompiledHelper(
      'vdesk-input.exe',
      'vdesk-input.cs',
      NATIVE_INPUT_CS,
      ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll']
    );
    if (!this.nativeExePath) {
      logAgent('WARN', 'vdesk-input.exe compilation/lookup returned null, will use PowerShell input fallback');
    }
    return this.nativeExePath;
  }

  private ensureStarted(): boolean {
    if (process.platform !== 'win32') return false;
    if (this.proc && !this.proc.killed && this.proc.stdin?.writable) return true;

    const nativeExe = this.ensureNativeInputExe();
    const bridgePath = resolveWindowsScript('input-bridge.ps1');

    let spawnedProc: ChildProcess;
    if (nativeExe) {
      this.isNative = true;
      spawnedProc = spawn(nativeExe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = spawnedProc;
      logAgent('INFO', `Input daemon spawned (mode=native, pid=${spawnedProc.pid || 0})`);
      spawnedProc.stdin?.on('error', (err) => {
        logAgent('WARN', `[input-native] stdin error: ${err.message}`);
        if (this.proc === spawnedProc) this.dispose();
      });
      spawnedProc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (text) logAgent('WARN', `[input-native] ${text}`);
      });
      if (spawnedProc.stdout) {
        const rl = readline.createInterface({ input: spawnedProc.stdout });
        this.rl = rl;
        rl.on('line', (line) => {
          if (this.proc !== spawnedProc) return;
          const t = line.trim();
          if (t === 'RDY' || t.startsWith('RDY:')) {
            logAgent('INFO', `[input-native] Ready (${t})`);
          } else if (t.startsWith('CLIP:')) {
            try {
              const txt = Buffer.from(t.slice(5), 'base64').toString('utf8');
              this.onClipboardRead?.(txt);
            } catch {
              // ignore
            }
          }
        });
      }
    } else if (fs.existsSync(bridgePath)) {
      this.isNative = false;
      spawnedProc = spawn(
        'powershell.exe',
        ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', bridgePath, '-Daemon'],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      this.proc = spawnedProc;
      logAgent('INFO', `Input daemon spawned (mode=powershell, pid=${spawnedProc.pid || 0})`);
      spawnedProc.stdin?.on('error', (err) => {
        logAgent('WARN', `[input-ps] stdin error: ${err.message}`);
        if (this.proc === spawnedProc) this.dispose();
      });
      spawnedProc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim();
        if (text) logAgent('WARN', `[input-ps] ${text}`);
      });
      if (spawnedProc.stdout) {
        const rl = readline.createInterface({ input: spawnedProc.stdout });
        this.rl = rl;
        rl.on('line', (line) => {
          if (this.proc !== spawnedProc) return;
          const trimmed = line.trim();
          if (trimmed === 'RDY') {
            logAgent('INFO', '[input-ps] Ready');
            return;
          }
          try {
            const parsed = JSON.parse(trimmed) as { type?: string; text?: string };
            if (parsed.type === 'clipboard' && typeof parsed.text === 'string') {
              this.onClipboardRead?.(parsed.text);
            }
          } catch {
            // ignore
          }
        });
      }
    } else {
      logAgent('ERROR', 'No input helper executable or input-bridge.ps1 available');
      return false;
    }

    spawnedProc.on('error', (err) => {
      logAgent('ERROR', `Input daemon error: ${err.message}`);
      if (this.proc === spawnedProc) this.dispose();
    });
    spawnedProc.on('exit', (code, signal) => {
      if (this.proc === spawnedProc) {
        this.proc = null;
        try { this.rl?.close(); } catch { /* ignore */ }
        this.rl = null;
        logAgent('WARN', `Input daemon exited (code=${code}, signal=${signal || 'none'})`);
      }
    });

    return true;
  }

  sendRaw(nativeLine: string, psFallbackPayload: Record<string, unknown>): void {
    if (!this.ensureStarted() || !this.proc?.stdin?.writable) return;
    try {
      if (this.isNative) {
        this.proc.stdin.write(`${nativeLine}\n`);
      } else {
        this.proc.stdin.write(`${JSON.stringify(psFallbackPayload)}\n`);
      }
    } catch {
      this.dispose();
    }
  }

  dispose(): void {
    const proc = this.proc;
    this.proc = null;
    try { this.rl?.close(); } catch { /* ignore */ }
    this.rl = null;
    try {
      proc?.kill();
    } catch {
      // ignore
    }
    if (process.platform === 'win32' && proc?.pid) {
      execFile('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], () => {});
    }
  }
}

const winCaptureDaemon = new WindowsCaptureDaemon();
const winInputDaemon = new WindowsInputDaemon();

function getQualityParams(
  quality: QualityPreset,
  monitorWidth = 1920,
  congestionLevel = 0,
  wanHighRtt = false,
  idleSharp = false
): { scale: number; jpegQ: number; minIntervalMs: number } {
  let maxW = 1280;
  let jpegQ = wanHighRtt ? 58 : 72;
  let minIntervalMs = 33;

  if (quality === 'low') {
    maxW = wanHighRtt ? 960 : 1024;
    jpegQ = wanHighRtt ? 44 : 58;
    minIntervalMs = wanHighRtt ? 42 : 40;
  } else if (quality === 'high') {
    maxW = wanHighRtt ? 1600 : 1920;
    jpegQ = wanHighRtt ? 74 : 84;
    minIntervalMs = 33;
  }

  // Keep resolution (maxW/scale) constant across congestion levels so dirty-rect streaming
  // never resets into giant full-screen keyframes right when the link is recovering.
  if (congestionLevel === 1) {
    jpegQ = Math.min(jpegQ, quality === 'high' ? 56 : quality === 'low' ? 34 : 44);
    minIntervalMs = Math.max(minIntervalMs, quality === 'low' ? 52 : 48);
  } else if (congestionLevel >= 2) {
    jpegQ = Math.min(jpegQ, quality === 'high' ? 44 : quality === 'low' ? 28 : 36);
    minIntervalMs = Math.max(minIntervalMs, quality === 'low' ? 75 : 70);
  } else if (idleSharp) {
    jpegQ = quality === 'high' ? 86 : quality === 'low' ? 70 : 80;
  }

  const safeMonW = Math.max(640, monitorWidth || 1920);
  const scale = Math.min(1.0, Math.max(0.45, Number((maxW / safeMonW).toFixed(3))));
  return { scale, jpegQ, minIntervalMs };
}

function captureMonitorBinary(
  monitorIndex: number,
  quality: QualityPreset,
  forceKeyFrame: boolean,
  congestionLevel = 0,
  allowDirty = false,
  monitorWidth = 1920,
  wanHighRtt = false,
  idleSharp = false,
  hideCursor = false
): Promise<CaptureFrameResult | null> {
  const { scale, jpegQ } = getQualityParams(quality, monitorWidth, congestionLevel, wanHighRtt, idleSharp);

  if (process.platform === 'win32') {
    return winCaptureDaemon.capture(monitorIndex, scale, jpegQ, forceKeyFrame, allowDirty, hideCursor);
  }

  return new Promise((resolve) => {
    const tmpFile = path.join(os.tmpdir(), `vdesk-frame-${process.pid}.jpg`);
    execFile(
      'import',
      ['-window', 'root', '-quality', String(jpegQ), tmpFile],
      { timeout: 3000 },
      (err) => {
        if (err || !fs.existsSync(tmpFile)) {
          resolve(null);
          return;
        }
        try {
          const buf = fs.readFileSync(tmpFile);
          fs.unlinkSync(tmpFile);
          resolve({ width: 1920, height: 1080, jpegBuffer: buf });
        } catch {
          resolve(null);
        }
      }
    );
  });
}

async function captureMonitorFrame(monitorIndex: number, quality: QualityPreset): Promise<string | null> {
  const res = await captureMonitorBinary(monitorIndex, quality, true, 1, false, 1920);
  if (!res || !res.jpegBuffer) return null;
  return `data:image/jpeg;base64,${res.jpegBuffer.toString('base64')}`;
}

function toSendKeysString(event: Extract<RemoteInputEvent, { type: 'keydown' }>): string | null {
  const ignore = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'NumLock']);
  if (ignore.has(event.key)) return null;

  const specialMap: Record<string, string> = {
    Enter: '{ENTER}',
    Backspace: '{BACKSPACE}',
    Tab: '{TAB}',
    Escape: '{ESC}',
    Delete: '{DELETE}',
    Insert: '{INSERT}',
    Home: '{HOME}',
    End: '{END}',
    PageUp: '{PGUP}',
    PageDown: '{PGDN}',
    ArrowUp: '{UP}',
    ArrowDown: '{DOWN}',
    ArrowLeft: '{LEFT}',
    ArrowRight: '{RIGHT}',
    F1: '{F1}',
    F2: '{F2}',
    F3: '{F3}',
    F4: '{F4}',
    F5: '{F5}',
    F6: '{F6}',
    F7: '{F7}',
    F8: '{F8}',
    F9: '{F9}',
    F10: '{F10}',
    F11: '{F11}',
    F12: '{F12}',
    ' ': ' ',
  };

  let base = specialMap[event.key];
  if (!base) {
    if (event.key.length !== 1) return null;
    base = ['+', '^', '%', '~', '(', ')', '{', '}', '[', ']'].includes(event.key)
      ? `{${event.key}}`
      : event.key;
  }

  let prefix = '';
  if (event.ctrl) prefix += '^';
  if (event.alt) prefix += '%';
  if (event.shift && base.startsWith('{')) prefix += '+';
  return `${prefix}${base}`;
}

function handleLinuxInput(
  event: RemoteInputEvent,
  monitors: MonitorInfo[],
  onClipboardRead: (text: string) => void
): void {
  const mon = monitors[0] || { width: 1920, height: 1080 };
  if (event.type === 'mousemove' || event.type === 'mousedown' || event.type === 'mouseup') {
    const x = Math.round(event.x * mon.width);
    const y = Math.round(event.y * mon.height);
    if (event.type === 'mousemove') {
      execFile('xdotool', ['mousemove', String(x), String(y)], () => {});
    } else {
      const btn = event.button === 'right' ? '3' : event.button === 'middle' ? '2' : '1';
      const cmd = event.type === 'mousedown' ? 'mousedown' : 'mouseup';
      execFile('xdotool', ['mousemove', String(x), String(y), cmd, btn], () => {});
    }
  } else if (event.type === 'wheel') {
    const btn = event.deltaY > 0 ? '5' : '4';
    execFile('xdotool', ['click', btn], () => {});
  } else if (event.type === 'keydown') {
    if (event.key.length === 1 && !event.ctrl && !event.alt && !event.meta) {
      execFile('xdotool', ['type', '--clearmodifiers', '--', event.key], () => {});
    } else {
      const keyMap: Record<string, string> = {
        Enter: 'Return',
        Backspace: 'BackSpace',
        Escape: 'Escape',
        Tab: 'Tab',
        ArrowUp: 'Up',
        ArrowDown: 'Down',
        ArrowLeft: 'Left',
        ArrowRight: 'Right',
        Delete: 'Delete',
      };
      const mapped = keyMap[event.key] || event.key;
      if (mapped && /^[a-zA-Z0-9_]+$/.test(mapped)) {
        const mods: string[] = [];
        if (event.ctrl) mods.push('ctrl');
        if (event.alt) mods.push('alt');
        if (event.shift) mods.push('shift');
        execFile('xdotool', ['key', [...mods, mapped].join('+')], () => {});
      }
    }
  } else if (event.type === 'clipboard_set') {
    const p = spawn('xclip', ['-selection', 'clipboard']);
    p.stdin?.end(event.text);
  } else if (event.type === 'clipboard_get') {
    execFile('xclip', ['-selection', 'clipboard', '-o'], (err, stdout) => {
      if (!err) onClipboardRead(stdout || '');
    });
  } else if (event.type === 'launch_app') {
    if (event.app === 'browser') execFile('xdg-open', ['https://www.google.com'], () => {});
    else if (event.app === 'explorer') execFile('xdg-open', [os.homedir()], () => {});
    else if (event.app === 'terminal') execFile('x-terminal-emulator', [], () => {});
  }
}

function handleRemoteInput(
  event: RemoteInputEvent,
  monitors: MonitorInfo[],
  onClipboardRead: (text: string) => void
): void {
  if (process.platform !== 'win32') {
    handleLinuxInput(event, monitors, onClipboardRead);
    return;
  }

  const monIdx = 'monitorIndex' in event ? event.monitorIndex || 0 : 0;
  if (event.type === 'mousemove') {
    winInputDaemon.sendRaw(`M|${event.x}|${event.y}|${monIdx}`, {
      action: 'mousemove',
      x: event.x,
      y: event.y,
      monitorIndex: monIdx,
      button: 'left',
    });
  } else if (event.type === 'mousedown' || event.type === 'mouseup') {
    const op = event.type === 'mousedown' ? 'D' : 'U';
    const btn = event.button || 'left';
    winInputDaemon.sendRaw(`${op}|${event.x}|${event.y}|${btn}|${monIdx}`, {
      action: event.type,
      x: event.x,
      y: event.y,
      monitorIndex: monIdx,
      button: btn,
    });
  } else if (event.type === 'wheel') {
    const dy = Math.round(event.deltaY);
    winInputDaemon.sendRaw(`W|${event.x}|${event.y}|${dy}|${monIdx}`, {
      action: 'wheel',
      x: event.x,
      y: event.y,
      monitorIndex: monIdx,
      deltaY: dy,
    });
  } else if (event.type === 'keydown') {
    if (
      event.key.length === 1 &&
      ((!event.ctrl && !event.alt && !event.meta) || (event.ctrl && event.alt && !event.meta))
    ) {
      const b64Text = Buffer.from(event.key, 'utf8').toString('base64');
      winInputDaemon.sendRaw(`T|${b64Text}`, { action: 'unicode', text: b64Text });
      return;
    }
    const mapped = toSendKeysString(event);
    if (!mapped) return;
    winInputDaemon.sendRaw(`K|${Buffer.from(mapped, 'utf8').toString('base64')}`, { action: 'key', key: mapped });
  } else if (event.type === 'special_key') {
    winInputDaemon.sendRaw(`S|${event.combo}`, { action: event.combo });
  } else if (event.type === 'clipboard_set') {
    winInputDaemon.sendRaw(`C|${Buffer.from(event.text, 'utf8').toString('base64')}`, {
      action: 'clipboard',
      text: event.text,
    });
  } else if (event.type === 'clipboard_get') {
    winInputDaemon.sendRaw('G', { action: 'clipboard_get' });
  } else if (event.type === 'launch_app') {
    const target = event.app === 'custom' ? event.command || '' : event.app;
    winInputDaemon.sendRaw(`L|${Buffer.from(target, 'utf8').toString('base64')}`, {
      action: 'launch_app',
      text: target,
    });
  }
}

function listAvailableDrives(): string[] {
  if (process.platform !== 'win32') return ['/'];
  const drives: string[] = [];
  for (let code = 67; code <= 90; code++) {
    const drv = `${String.fromCharCode(code)}:\\`;
    try {
      if (fs.existsSync(drv)) drives.push(drv);
    } catch {
      // ignore unready drives
    }
  }
  return drives.length > 0 ? drives : ['C:\\'];
}

function listDirectory(requestedPath?: string): {
  currentPath: string;
  parentPath: string | null;
  drives: string[];
  entries: RemoteFileEntry[];
  error?: string;
} {
  const drives = listAvailableDrives();
  const target = requestedPath && requestedPath.trim() ? requestedPath.trim() : os.homedir();
  const resolved = path.resolve(target);

  try {
    const rawItems = fs.readdirSync(resolved, { withFileTypes: true });
    const entries: RemoteFileEntry[] = [];

    for (const item of rawItems) {
      const fullPath = path.join(resolved, item.name);
      let size = 0;
      let modifiedAt = '';
      try {
        const stat = fs.statSync(fullPath);
        size = item.isDirectory() ? 0 : stat.size;
        modifiedAt = stat.mtime.toISOString();
      } catch {
        // system protected file
      }
      entries.push({
        name: item.name,
        path: fullPath,
        isDirectory: item.isDirectory(),
        size,
        modifiedAt,
      });
    }

    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    const parsed = path.parse(resolved);
    const parentPath = parsed.root === resolved ? null : path.dirname(resolved);
    return { currentPath: resolved, parentPath, drives, entries };
  } catch (err) {
    return {
      currentPath: resolved,
      parentPath: path.dirname(resolved),
      drives,
      entries: [],
      error: err instanceof Error ? err.message : 'Sem permissão para ler pasta.',
    };
  }
}

function listRunningProcesses(): Promise<RemoteProcessEntry[]> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const cmd =
        'Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 80 Id,ProcessName,MainWindowTitle,@{Name="Mem";Expression={[math]::Round($_.WorkingSet64/1MB,1)}} | ConvertTo-Json -Compress';
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 5000 }, (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const list = Array.isArray(parsed) ? parsed : [parsed];
          resolve(
            list.map((p) => ({
              pid: Number(p.Id || 0),
              name: String(p.ProcessName || ''),
              title: String(p.MainWindowTitle || ''),
              memoryMb: Number(p.Mem || 0),
            }))
          );
        } catch {
          resolve([]);
        }
      });
      return;
    }

    execFile('ps', ['-eo', 'pid,comm,rss', '--sort=-rss'], { timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      const lines = stdout.trim().split('\n').slice(1, 81);
      const list: RemoteProcessEntry[] = [];
      for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 3) {
          list.push({
            pid: Number(parts[0]),
            name: parts[1],
            title: '',
            memoryMb: Math.round((Number(parts[2]) / 1024) * 10) / 10,
          });
        }
      }
      resolve(list);
    });
  });
}

function executeRemoteCommand(command: string, requestedCwd?: string): Promise<{
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number;
}> {
  return new Promise((resolve) => {
    const cwd = requestedCwd && fs.existsSync(requestedCwd) ? requestedCwd : os.homedir();
    const shellBin = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const psCmd =
      process.platform === 'win32'
        ? `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`
        : command;
    const args =
      process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCmd]
        : ['-c', command];

    const child = execFile(
      shellBin,
      args,
      { cwd, timeout: 25000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : err ? 1 : 0;
        resolve({
          cwd,
          stdout: stdout || '',
          stderr: stderr || (err && !stderr ? err.message : ''),
          exitCode: code,
        });
      }
    );
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
  });
}

function acquireSingleInstanceLock(): Promise<net.Server | null> {
  const hash = crypto
    .createHash('sha1')
    .update(process.platform === 'win32' ? BASE_DIR.toLowerCase() : BASE_DIR)
    .digest('hex')
    .slice(0, 12);
  const endpoint =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\vdesk-estacao-${hash}`
      : path.join(os.tmpdir(), `vdesk-estacao-${hash}.sock`);

  return new Promise((resolve) => {
    const tryListen = (retried: boolean) => {
      const srv = net.createServer((sock) => {
        try {
          sock.end('PONG\n');
        } catch {
          // ignore
        }
      });

      srv.once('listening', () => {
        resolve(srv);
      });

      srv.once('error', (err: NodeJS.ErrnoException) => {
        try {
          srv.close();
        } catch {
          // ignore
        }
        if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
          const probe = net.connect(endpoint);
          let settled = false;
          const timer = setTimeout(() => {
            if (!settled) {
              settled = true;
              try {
                probe.destroy();
              } catch {
                // ignore
              }
              resolve(null);
            }
          }, 700);
          probe.once('connect', () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try {
                probe.end();
              } catch {
                // ignore
              }
              resolve(null);
            }
          });
          probe.once('error', (probeErr: NodeJS.ErrnoException) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              if (!retried && process.platform !== 'win32' && probeErr.code === 'ECONNREFUSED') {
                try {
                  fs.unlinkSync(endpoint);
                } catch {
                  // ignore
                }
                tryListen(true);
              } else {
                resolve(null);
              }
            }
          });
        } else {
          resolve(null);
        }
      });

      try {
        srv.listen(endpoint);
      } catch {
        resolve(null);
      }
    };

    tryListen(false);
  });
}

async function startSilentAgent(): Promise<void> {
  const instanceLockServer = await acquireSingleInstanceLock();
  if (!instanceLockServer) {
    process.exit(0);
    return;
  }

  if (process.platform === 'win32') {
    execFile('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'vdesk-border*' -or $_.ProcessName -like 'vdesk-tray*' -or $_.ProcessName -eq 'vdesk-meu-id' } | Stop-Process -Force -ErrorAction SilentlyContinue",
    ], { windowsHide: true }, () => {});
  }

  const config = loadConfig();
  let serverUrl = config.serverUrl || (await discoverServerViaLan());
  const machineId = getPersistentMachineId(config.machineId);
  let currentAccessCode = loadSavedAccessCode();

  let monitors = detectMonitors();
  let activeStream = false;
  let activeMonitorIndex = 0;
  let activeQuality: QualityPreset = 'balanced';
  let allowDirtyFrames = true;
  let hideRemoteCursor = false;

  // Phase 3: Secure atomic auto-update & automatic rollback state
  const currentScriptPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
  const updateStatePath = path.join(BASE_DIR, 'update-state.json');
  const prevBackupPath = currentScriptPath ? `${currentScriptPath}.prev` : '';
  const stagedUpdatePath = currentScriptPath ? `${currentScriptPath}.new` : '';
  const pinnedPubKeyPath = path.join(BASE_DIR, 'update-signing-pub.pem');

  interface UpdateState {
    status: 'verifying' | 'rollback' | 'ok';
    fromVersion: string;
    toVersion: string;
    startedAt: number;
    rollbackTimeoutMs: number;
    reason?: string;
  }

  let pendingUpdatePayload: Record<string, unknown> | null = null;
  let updateInProgress = false;
  let rollbackWatchdog: ReturnType<typeof setTimeout> | null = null;

  const readUpdateState = (): UpdateState | null => {
    try {
      if (!fs.existsSync(updateStatePath)) return null;
      return JSON.parse(fs.readFileSync(updateStatePath, 'utf8')) as UpdateState;
    } catch {
      return null;
    }
  };

  const writeUpdateState = (st: UpdateState | null) => {
    try {
      if (!st) {
        if (fs.existsSync(updateStatePath)) fs.unlinkSync(updateStatePath);
        return;
      }
      fs.writeFileSync(updateStatePath, JSON.stringify(st, null, 2), 'utf8');
    } catch (err) {
      logAgent('WARN', `Failed to persist update-state.json: ${String(err)}`);
    }
  };

  const triggerRollbackAndExit = (reason: string, toVersion: string, fromVersion: string) => {
    logAgent('ERROR', `[auto-update] Triggering automatic rollback (${toVersion} -> ${fromVersion}): ${reason}`);
    try {
      if (prevBackupPath && fs.existsSync(prevBackupPath) && currentScriptPath) {
        const tmpRestore = `${currentScriptPath}.restore`;
        fs.copyFileSync(prevBackupPath, tmpRestore);
        fs.renameSync(tmpRestore, currentScriptPath);
      }
      writeUpdateState({
        status: 'rollback',
        fromVersion,
        toVersion,
        startedAt: Date.now(),
        rollbackTimeoutMs: 0,
        reason,
      });
    } catch (err) {
      logAgent('ERROR', `[auto-update] Rollback restore failed: ${String(err)}`);
    }
    if (process.env.VDESK_UPDATE_NO_REEXEC === '1') {
      process.exit(43);
    }
    try {
      const child = spawn(process.execPath, [currentScriptPath, ...process.argv.slice(2)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
    } catch (err) {
      logAgent('ERROR', `[auto-update] Failed to spawn rolled-back agent: ${String(err)}`);
    }
    process.exit(43);
  };

  const startupUpdateState = readUpdateState();
  if (startupUpdateState?.status === 'verifying') {
    const timeoutMs = Number(process.env.VDESK_UPDATE_ROLLBACK_MS || startupUpdateState.rollbackTimeoutMs || 120000);
    const remaining = Math.max(2000, timeoutMs - Math.max(0, Date.now() - startupUpdateState.startedAt));
    logAgent('INFO', `[auto-update] Verifying new version v${startupUpdateState.toVersion} (rollback watchdog=${remaining}ms)`);
    rollbackWatchdog = setTimeout(() => {
      rollbackWatchdog = null;
      triggerRollbackAndExit(
        `Versão v${startupUpdateState.toVersion} não autenticou no servidor em ${Math.round(timeoutMs / 1000)}s.`,
        startupUpdateState.toVersion,
        startupUpdateState.fromVersion
      );
    }, remaining);
  }

  const downloadUpdateBuffer = (downloadUrl: string, bearerToken: string): Promise<Buffer> => {
    return new Promise((resolve, reject) => {
      const parsed = new URL(downloadUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        reject(new Error(`Protocolo inválido para update: ${parsed.protocol}`));
        return;
      }
      const mod = parsed.protocol === 'https:' ? https : http;
      const req = mod.request(
        parsed,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${bearerToken}` },
          timeout: 30000,
        },
        (res) => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            res.resume();
            reject(new Error(`Download falhou com HTTP ${res.statusCode || 0}`));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > 25 * 1024 * 1024) {
              req.destroy(new Error('Pacote de atualização excede o limite de segurança (25 MB)'));
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        }
      );
      req.on('timeout', () => req.destroy(new Error('Timeout no download da atualização')));
      req.on('error', reject);
      req.end();
    });
  };

  const applyPendingAgentUpdate = async (sendSock: WebSocket, payload: Record<string, unknown>) => {
    if (updateInProgress) return;
    if (activeStream) {
      pendingUpdatePayload = payload;
      if (sendSock.readyState === WebSocket.OPEN) {
        sendSock.send(JSON.stringify({
          type: 'agent:update_status',
          status: 'pending',
          targetVersion: String(payload.version || ''),
          message: 'Aguardando encerramento da sessão remota ativa.',
        }));
      }
      return;
    }
    const targetVersion = String(payload.version || '').trim();
    const expectedSha = String(payload.sha256 || '').trim().toLowerCase();
    const signatureB64 = String(payload.signature || '').trim();
    const pubKeyPem = String(payload.publicKeyPem || '').trim();
    const downloadPath = String(payload.downloadPath || '/api/agent/update-bundle');
    const token = String(payload.token || '').trim();
    const rollbackTimeoutMs = Math.max(5000, Math.min(10 * 60 * 1000, Number(payload.rollbackTimeoutMs || process.env.VDESK_UPDATE_ROLLBACK_MS || 120000)));

    const sendStatus = (status: string, message: string) => {
      try {
        if (sendSock.readyState === WebSocket.OPEN) {
          sendSock.send(JSON.stringify({ type: 'agent:update_status', status, targetVersion, message }));
        }
      } catch {
        // ignore
      }
    };

    if (!currentScriptPath || !fs.existsSync(currentScriptPath) || !targetVersion || !expectedSha || !token) {
      sendStatus('failed', 'Parâmetros ou caminho do agente inválidos para atualização automática.');
      return;
    }

    updateInProgress = true;
    try {
      sendStatus('downloading', `Baixando versão v${targetVersion}...`);
      const wsParsed = new URL(serverUrl);
      const httpProto = wsParsed.protocol === 'wss:' ? 'https:' : 'http:';
      const downloadUrl = `${httpProto}//${wsParsed.host}${downloadPath.startsWith('/') ? downloadPath : `/${downloadPath}`}`;
      const buf = await downloadUpdateBuffer(downloadUrl, token);

      const actualSha = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
      const shaA = Buffer.from(actualSha);
      const shaB = Buffer.from(expectedSha);
      if (shaA.length !== shaB.length || !crypto.timingSafeEqual(shaA, shaB)) {
        throw new Error('Validação SHA-256 falhou (pacote corrompido ou alterado).');
      }

      // Verify Ed25519 signature (trust-on-first-use pin on disk so subsequent updates stay anchored)
      if (signatureB64) {
        let effectivePubKey = pubKeyPem;
        if (fs.existsSync(pinnedPubKeyPath)) {
          effectivePubKey = fs.readFileSync(pinnedPubKeyPath, 'utf8').trim();
        }
        if (effectivePubKey) {
          const validSig = crypto.verify(null, buf, crypto.createPublicKey(effectivePubKey), Buffer.from(signatureB64, 'base64'));
          if (!validSig) {
            throw new Error('Assinatura Ed25519 inválida para o pacote de atualização.');
          }
          if (!fs.existsSync(pinnedPubKeyPath)) {
            fs.writeFileSync(pinnedPubKeyPath, effectivePubKey, { encoding: 'utf8', mode: 0o600 });
          }
        }
      }

      sendStatus('applying', `Aplicando v${targetVersion} com backup para rollback...`);
      fs.writeFileSync(stagedUpdatePath, buf);
      fs.copyFileSync(currentScriptPath, prevBackupPath);
      fs.renameSync(stagedUpdatePath, currentScriptPath);
      writeUpdateState({
        status: 'verifying',
        fromVersion: AGENT_VERSION,
        toVersion: targetVersion,
        startedAt: Date.now(),
        rollbackTimeoutMs,
      });
      logAgent('INFO', `[auto-update] Swapped to v${targetVersion} atomically (backup saved at ${prevBackupPath}). Restarting...`);
      pendingUpdatePayload = null;
      if (process.env.VDESK_UPDATE_NO_REEXEC === '1') {
        updateInProgress = false;
        return;
      }
      const child = spawn(process.execPath, [currentScriptPath, ...process.argv.slice(2)], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      cleanupAll();
      process.exit(0);
    } catch (err) {
      const msgText = err instanceof Error ? err.message : String(err);
      logAgent('ERROR', `[auto-update] Failed: ${msgText}`);
      try {
        if (stagedUpdatePath && fs.existsSync(stagedUpdatePath)) fs.unlinkSync(stagedUpdatePath);
      } catch {
        // ignore
      }
      sendStatus('failed', msgText);
      updateInProgress = false;
    }
  };
  let locked = false;
  let lockProcess: ChildProcess | null = null;
  let borderProcess: ChildProcess | null = null;
  let consentProcess: ChildProcess | null = null;
  let pendingConsentSessionId: string | null = null;
  let reconnectDelay = 2000;
  let failedAttempts = 0;

  const stopLockProcess = () => {
    const proc = lockProcess;
    lockProcess = null;
    if (!proc) return;
    try {
      proc.stdin?.write('UNLOCK\n');
      proc.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill();
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && proc.pid) {
        execFile('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], () => {});
      }
    }, 180);
  };

  const applyLockState = (shouldLock: boolean, activeWs?: WebSocket) => {
    locked = shouldLock;
    if (process.platform === 'win32') {
      if (shouldLock && !lockProcess) {
        const nativeLockExe = ensureCompiledHelper(
          'vdesk-lock.exe',
          'vdesk-lock.cs',
          NATIVE_LOCK_CS,
          ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll']
        );
        if (nativeLockExe) {
          lockProcess = spawn(nativeLockExe, [], {
            windowsHide: false,
            stdio: ['pipe', 'ignore', 'ignore'],
          });
          lockProcess.on('exit', () => {
            lockProcess = null;
          });
        } else {
          const lockScript = resolveWindowsScript('lock-screen.ps1');
          if (fs.existsSync(lockScript)) {
            lockProcess = spawn(
              'powershell.exe',
              ['-STA', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', lockScript],
              { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] }
            );
            lockProcess.on('exit', () => {
              lockProcess = null;
            });
          }
        }
      } else if (!shouldLock) {
        stopLockProcess();
      }
    }
    if (activeWs && activeWs.readyState === WebSocket.OPEN) {
      void getActiveWindowsUserAsync().then((activeUser) => {
        if (activeWs.readyState !== WebSocket.OPEN) return;
        activeWs.send(
          JSON.stringify({
            type: 'agent:heartbeat',
            hostname: os.hostname(),
            localIp: getLocalIp(),
            windowsUser: activeUser,
            monitors,
            locked,
            serverRole: currentServerIdx === 0 ? 'primary' : 'backup',
            connectedServerUrl: serverUrl,
          })
        );
      });
    }
  };

  const startBorderOverlay = (monIndex: number) => {
    if (process.platform !== 'win32') return;
    if (borderProcess && !borderProcess.killed && borderProcess.stdin?.writable) {
      try {
        borderProcess.stdin.write(`MON ${monIndex}\n`);
        return;
      } catch {
        // respawn below
      }
    }
    const nativeBorderExe = ensureCompiledHelper(
      'vdesk-border.exe',
      'vdesk-border.cs',
      NATIVE_BORDER_CS,
      ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll']
    );
    if (!nativeBorderExe) return;
    borderProcess = spawn(nativeBorderExe, [String(monIndex)], {
      windowsHide: false,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    borderProcess.on('exit', () => {
      borderProcess = null;
    });
  };

  const updateBorderOverlay = (monIndex: number) => {
    if (process.platform !== 'win32') return;
    if (borderProcess && !borderProcess.killed && borderProcess.stdin?.writable) {
      try {
        borderProcess.stdin.write(`MON ${monIndex}\n`);
      } catch {
        // ignore
      }
    }
  };

  const stopBorderOverlay = () => {
    const proc = borderProcess;
    borderProcess = null;
    if (!proc) return;
    try {
      proc.stdin?.write('STOP\n');
      proc.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill();
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && proc.pid) {
        execFile('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], () => {});
      }
    }, 150);
  };

  let trayProcess: ChildProcess | null = null;
  let lastTrayStatus = 'connecting';
  let lastTrayAdmin = '';

  const sendTrayLine = (line: string) => {
    if (trayProcess && !trayProcess.killed && trayProcess.stdin?.writable) {
      try {
        trayProcess.stdin.write(line + '\n');
      } catch {
        // ignore
      }
    }
  };

  const startTrayHelper = () => {
    if (process.platform !== 'win32') return;
    if (trayProcess && !trayProcess.killed && trayProcess.stdin?.writable) {
      if (currentAccessCode) sendTrayLine(`ID ${currentAccessCode}`);
      sendTrayLine(`STATUS ${lastTrayStatus}${lastTrayAdmin ? ` ${lastTrayAdmin}` : ''}`);
      return;
    }
    const nativeTrayExe = ensureCompiledHelper(
      'vdesk-tray.exe',
      'vdesk-tray.cs',
      NATIVE_TRAY_CS,
      ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll']
    );
    if (!nativeTrayExe) return;
    try {
      const stableMeuIdPath = path.join(BASE_DIR, 'vdesk-meu-id.exe');
      fs.copyFileSync(nativeTrayExe, stableMeuIdPath);
    } catch {
      // ignore if locked
    }
    const args = ['--hidden'];
    if (currentAccessCode) args.push(currentAccessCode);
    trayProcess = spawn(nativeTrayExe, args, {
      windowsHide: false,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    trayProcess.on('exit', () => {
      trayProcess = null;
    });
    setTimeout(() => {
      if (currentAccessCode) sendTrayLine(`ID ${currentAccessCode}`);
      sendTrayLine(`STATUS ${lastTrayStatus}${lastTrayAdmin ? ` ${lastTrayAdmin}` : ''}`);
    }, 250);
  };

  const updateTrayState = (status: 'connecting' | 'online' | 'session', adminName?: string) => {
    lastTrayStatus = status;
    lastTrayAdmin = adminName || '';
    if (process.platform !== 'win32') return;
    startTrayHelper();
    if (currentAccessCode) sendTrayLine(`ID ${currentAccessCode}`);
    sendTrayLine(`STATUS ${status}${adminName ? ` ${adminName}` : ''}`);
  };

  const stopTrayHelper = () => {
    const proc = trayProcess;
    trayProcess = null;
    if (!proc) return;
    try {
      proc.stdin?.write('STOP\n');
      proc.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill();
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && proc.pid) {
        execFile('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], () => {});
      }
    }, 150);
  };

  const stopConsentPrompt = () => {
    pendingConsentSessionId = null;
    const proc = consentProcess;
    consentProcess = null;
    if (!proc) return;
    try {
      proc.stdin?.write('CANCEL\n');
      proc.stdin?.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill();
      } catch {
        // ignore
      }
      if (process.platform === 'win32' && proc.pid) {
        execFile('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], () => {});
      }
    }, 150);
  };

  const startConsentPrompt = (
    sessionId: string,
    adminName: string,
    onDone: (accepted: boolean, reason?: string) => void
  ) => {
    stopConsentPrompt();
    pendingConsentSessionId = sessionId;
    if (process.platform !== 'win32') {
      pendingConsentSessionId = null;
      onDone(true);
      return;
    }

    const nativeConsentExe = ensureCompiledHelper(
      'vdesk-consent.exe',
      'vdesk-consent.cs',
      NATIVE_CONSENT_CS,
      ['System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll']
    );
    if (!nativeConsentExe) {
      pendingConsentSessionId = null;
      onDone(true);
      return;
    }

    const admB64 = Buffer.from(adminName || 'Administrador', 'utf8').toString('base64');
    const hostB64 = Buffer.from(os.hostname(), 'utf8').toString('base64');
    const proc = spawn(nativeConsentExe, [admB64, hostB64], {
      windowsHide: false,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    consentProcess = proc;

    let stdoutAcc = '';
    let settled = false;
    const finish = (codeStr: string) => {
      if (settled) return;
      settled = true;
      if (consentProcess === proc) consentProcess = null;
      if (pendingConsentSessionId !== sessionId) return;
      pendingConsentSessionId = null;
      const trimmed = codeStr.trim().toUpperCase();
      if (trimmed === 'ALLOW') {
        onDone(true);
      } else if (trimmed === 'TIMEOUT') {
        onDone(false, 'Tempo esgotado aguardando permissão do usuário na estação.');
      } else if (trimmed === 'CANCEL') {
        // Admin cancelled; no rejection notice needed
      } else {
        onDone(false, 'O usuário recusou a solicitação de acesso remoto.');
      }
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdoutAcc += chunk.toString('utf8');
    });
    proc.on('exit', () => {
      finish(stdoutAcc);
    });
    proc.on('error', () => {
      finish('DENY');
    });
  };

  let streamTimer: ReturnType<typeof setTimeout> | null = null;
  let streamWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  let thumbTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let authWaitTimer: ReturnType<typeof setTimeout> | null = null;

  const machineIdBuf = Buffer.from(machineId, 'utf8');
  let directWss: WebSocketServer | null = null;
  let directPort = 0;
  let directToken: string | null = null;
  let directAdminWs: WebSocket | null = null;
  let multiAdminActive = false;

  interface DirectSessionHooks {
    onDirectAttach: (dws: WebSocket) => void;
    onDirectDetach: () => void;
    onFrameAck: (ts: number, congested: boolean) => void;
    onRemoteInput: (event: RemoteInputEvent) => void;
    onSessionConfig: (msg: Record<string, unknown>) => void;
    onRequestKeyframe: () => void;
  }
  let activeDirectHooks: DirectSessionHooks | null = null;

  const closeDirectSession = () => {
    directToken = null;
    const old = directAdminWs;
    directAdminWs = null;
    if (old) {
      try {
        old.close(1000, 'Session ended');
      } catch {
        // ignore
      }
    }
  };

  const startDirectLanServer = () => {
    if (directWss) return;
    const bindServer = (portToTry: number) => {
      const server = new WebSocketServer({
        host: '0.0.0.0',
        port: portToTry,
        perMessageDeflate: false,
        maxPayload: 32 * 1024 * 1024,
      });

      server.once('listening', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
          directPort = addr.port;
          logAgent('INFO', `Direct LAN WebSocket listening on 0.0.0.0:${directPort}`);
          ensureDirectFirewallRule(directPort);
        }
      });

      server.on('error', (err: NodeJS.ErrnoException) => {
        if (portToTry !== 0 && err.code === 'EADDRINUSE') {
          try {
            server.close();
          } catch {
            // ignore
          }
          directWss = null;
          bindServer(0);
        } else {
          logAgent('WARN', `Direct LAN WebSocket error: ${err.message}`);
        }
      });

      server.on('connection', (dws, req) => {
        let providedToken = '';
        try {
          const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
          providedToken = parsedUrl.searchParams.get('token') || '';
        } catch {
          providedToken = '';
        }

        if (!directToken || !providedToken || providedToken !== directToken || !activeStream || multiAdminActive) {
          try {
            dws.close(4003, 'Unauthorized direct session');
          } catch {
            // ignore
          }
          return;
        }

        try {
          const sock = (dws as unknown as { _socket?: { setNoDelay?: (v: boolean) => void; setKeepAlive?: (e: boolean, d: number) => void } })._socket;
          sock?.setNoDelay?.(true);
          sock?.setKeepAlive?.(true, 10000);
        } catch {
          // ignore
        }

        const prev = directAdminWs;
        directAdminWs = dws;
        if (prev && prev !== dws) {
          try {
            prev.close(4000, 'Replaced by newer direct connection');
          } catch {
            // ignore
          }
        }

        logAgent('INFO', `Direct LAN admin attached from ${req.socket.remoteAddress || 'unknown'}`);
        activeDirectHooks?.onDirectAttach(dws);

        dws.on('message', (raw) => {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          } catch {
            return;
          }

          switch (msg.type) {
            case 'admin:frame_ack':
              activeDirectHooks?.onFrameAck(typeof msg.ts === 'number' ? msg.ts : 0, Boolean(msg.congested));
              break;
            case 'admin:input':
              if (msg.event && typeof msg.event === 'object') {
                activeDirectHooks?.onRemoteInput(msg.event as RemoteInputEvent);
              }
              break;
            case 'admin:session_config':
              activeDirectHooks?.onSessionConfig(msg);
              break;
            case 'admin:request_keyframe':
              activeDirectHooks?.onRequestKeyframe();
              break;
            case 'admin:ping':
              if (dws.readyState === WebSocket.OPEN) {
                try {
                  dws.send(JSON.stringify({ type: 'server:pong', ts: typeof msg.ts === 'number' ? msg.ts : 0 }));
                } catch {
                  // ignore
                }
              }
              break;
            default:
              break;
          }
        });

        dws.on('close', () => {
          if (directAdminWs === dws) {
            directAdminWs = null;
            logAgent('INFO', 'Direct LAN admin disconnected; falling back to relay if session active');
            activeDirectHooks?.onDirectDetach();
          }
        });

        dws.on('error', () => {
          if (directAdminWs === dws) {
            directAdminWs = null;
            activeDirectHooks?.onDirectDetach();
          }
        });
      });

      directWss = server;
    };

    bindServer(DIRECT_LAN_PORT);
  };

  startDirectLanServer();

  const normalizeWsUrl = (raw: string): string | null => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
      if (!parsed.hostname) return null;
      if (!parsed.pathname || parsed.pathname === '/') parsed.pathname = '/ws/agent';
      return parsed.toString();
    } catch {
      return null;
    }
  };

  let backupServerUrls: string[] = Array.isArray(config.backupServerUrls)
    ? config.backupServerUrls.map((u) => normalizeWsUrl(String(u))).filter((u): u is string => Boolean(u))
    : [];
  let failoverDelayMs = Math.max(
    1000,
    Math.min(10 * 60 * 1000, Number(process.env.VDESK_FAILOVER_DELAY_MS || config.failoverDelayMs || 30_000))
  );
  let primaryDwellMs = Math.max(
    1000,
    Math.min(15 * 60 * 1000, Number(process.env.VDESK_PRIMARY_DWELL_MS || config.primaryDwellMs || 60_000))
  );

  const buildServerPool = (primary: string): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const candidate of [primary, ...backupServerUrls]) {
      const norm = normalizeWsUrl(candidate) || candidate;
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  };

  let primaryServerUrl = normalizeWsUrl(serverUrl) || serverUrl;
  let serverPool = buildServerPool(primaryServerUrl);
  let currentServerIdx = 0;
  let primaryUnreachableSince: number | null = null;
  let primaryHealthySince: number | null = null;
  let primaryProbeTimer: ReturnType<typeof setInterval> | null = null;
  let activeWsRef: WebSocket | null = null;
  let intentionalSwitch = false;

  const persistFailoverConfig = (nextBackups: string[], nextDelayMs: number, nextDwellMs: number) => {
    backupServerUrls = nextBackups.map((u) => normalizeWsUrl(u)).filter((u): u is string => Boolean(u)).slice(0, 5);
    failoverDelayMs = Math.max(1000, Math.min(10 * 60 * 1000, Number(process.env.VDESK_FAILOVER_DELAY_MS || nextDelayMs || 30_000)));
    primaryDwellMs = Math.max(1000, Math.min(15 * 60 * 1000, Number(process.env.VDESK_PRIMARY_DWELL_MS || nextDwellMs || 60_000)));
    const curUrl = serverPool[currentServerIdx] || serverUrl;
    serverPool = buildServerPool(primaryServerUrl);
    const foundIdx = serverPool.indexOf(curUrl);
    currentServerIdx = foundIdx >= 0 ? foundIdx : 0;
    try {
      const nextCfg: AgentConfig = {
        ...config,
        backupServerUrls,
        failoverDelayMs,
        primaryDwellMs,
      };
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(nextCfg, null, 2), 'utf8');
      config.backupServerUrls = backupServerUrls;
      config.failoverDelayMs = failoverDelayMs;
      config.primaryDwellMs = primaryDwellMs;
    } catch (err) {
      logAgent('WARN', `[failover] Failed to persist failover config: ${String(err)}`);
    }
  };

  const stopPrimaryProbe = () => {
    if (primaryProbeTimer) {
      clearInterval(primaryProbeTimer);
      primaryProbeTimer = null;
    }
    primaryHealthySince = null;
  };

  const probePrimaryHealth = (urlToProbe: string): Promise<boolean> => {
    return new Promise((resolve) => {
      try {
        const parsed = new URL(urlToProbe);
        const isTls = parsed.protocol === 'wss:';
        const mod = isTls ? https : http;
        const healthUrl = `${isTls ? 'https:' : 'http:'}//${parsed.host}/api/health`;
        const req = mod.get(healthUrl, { timeout: 4000 }, (res) => {
          res.resume();
          resolve(Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300));
        });
        req.on('timeout', () => {
          req.destroy();
          resolve(false);
        });
        req.on('error', () => resolve(false));
      } catch {
        resolve(false);
      }
    });
  };

  const startPrimaryProbeIfOnBackup = () => {
    stopPrimaryProbe();
    if (currentServerIdx === 0 || serverPool.length <= 1) return;
    const probeIntervalMs = Math.max(800, Math.min(15_000, Math.floor(primaryDwellMs / 3)));
    logAgent('INFO', `[failover] Connected to backup server (${serverPool[currentServerIdx]}). Probing primary every ${probeIntervalMs}ms (dwell=${primaryDwellMs}ms)`);
    primaryProbeTimer = setInterval(async () => {
      if (currentServerIdx === 0) {
        stopPrimaryProbe();
        return;
      }
      const ok = await probePrimaryHealth(serverPool[0]);
      if (!ok) {
        primaryHealthySince = null;
        return;
      }
      if (primaryHealthySince === null) {
        primaryHealthySince = Date.now();
        logAgent('INFO', `[failover] Primary server ${serverPool[0]} responded healthy; waiting ${primaryDwellMs}ms stability dwell`);
        return;
      }
      if (Date.now() - primaryHealthySince >= primaryDwellMs) {
        if (activeStream) {
          return; // Never interrupt an active remote session to switch back
        }
        logAgent('INFO', `[failover] Primary server stable for ${primaryDwellMs}ms; returning to primary ${serverPool[0]}`);
        stopPrimaryProbe();
        primaryUnreachableSince = null;
        currentServerIdx = 0;
        serverUrl = serverPool[0];
        intentionalSwitch = true;
        try { activeWsRef?.close(1000, 'Failback to primary'); } catch { /* ignore */ }
      }
    }, probeIntervalMs);
  };

  logAgent('INFO', `Agent starting (version=${AGENT_VERSION}, serverUrl=${serverUrl}, backups=${backupServerUrls.length})`);

  const connect = () => {
    serverUrl = serverPool[currentServerIdx] || primaryServerUrl;
    const roleLabel = currentServerIdx === 0 ? 'primary' : 'backup';
    let ws: WebSocket;
    try {
      ws = new WebSocket(serverUrl, {
        maxPayload: 32 * 1024 * 1024,
        perMessageDeflate: false,
        handshakeTimeout: 10000,
      });
      activeWsRef = ws;
    } catch (err) {
      logAgent('ERROR', `WebSocket constructor failed (${roleLabel}): ${err instanceof Error ? err.message : String(err)}`);
      setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 1.5, 30000);
      return;
    }

    winInputDaemon.setClipboardHandler((text) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'agent:clipboard', text }));
      }
    });

    let inFlightFrames = 0;
    let inFlightBytes = 0;
    const frameSentEntries: Array<{ ts: number; bytes: number }> = [];
    let smoothedRttMs = 115;
    let hasRttSample = false;
    let baselineRttMs: number | null = null;
    let minRttCurWindow = Infinity;
    let minRttPrevWindow = Infinity;
    let minRttWindowStartedAt = Date.now();
    let wanHighRttActive = false;
    let serverCongestedUntil = 0;
    let effectiveCongestion = 0;
    let congestionHoldUntil = 0;
    let lastFrameSentAt = 0;
    let lastKeyFrameAt = 0;
    let lastRttReportAt = 0;
    let needsIdleRefinement = false;
    let idleUnchangedSinceAt = 0;
    let forceNextKeyFrame = true;
    let loggedFirstFrameThisAttach = false;
    let loggedFirstInputThisAttach = false;
    let consecutiveNullCaptures = 0;
    let statsWindowStartedAt = Date.now();
    let statsFramesSent = 0;
    let statsUnchanged = 0;
    let statsFullFrames = 0;
    let statsTotalBytes = 0;
    let statsTotalCapMs = 0;
    let statsTotalRects = 0;
    let statsMaxCapMs = 0;
    let streamBusy = false;
    let pendingImmediateAfterBusy = false;
    let lastActivityAt = Date.now();
    let reconnectScheduled = false;
    let connectWaitTimer: ReturnType<typeof setTimeout> | null = null;
    let terminateFallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const getStreamSocket = (): WebSocket => {
      if (directAdminWs && directAdminWs.readyState === WebSocket.OPEN && !multiAdminActive) {
        return directAdminWs;
      }
      return ws;
    };

    const isDirectActive = (): boolean => {
      return Boolean(directAdminWs && directAdminWs.readyState === WebSocket.OPEN && !multiAdminActive);
    };

    const isWssServer = (): boolean => /^wss:\/\//i.test(serverUrl);

    let directEndpointRetryTimer: ReturnType<typeof setTimeout> | null = null;
    const publishDirectEndpoints = () => {
      if (isWssServer() || multiAdminActive || ws.readyState !== WebSocket.OPEN) return;
      if (directPort <= 0) {
        if (!directEndpointRetryTimer) {
          directEndpointRetryTimer = setTimeout(() => {
            directEndpointRetryTimer = null;
            publishDirectEndpoints();
          }, 250);
        }
        return;
      }
      if (directEndpointRetryTimer) {
        clearTimeout(directEndpointRetryTimer);
        directEndpointRetryTimer = null;
      }
      const ips = getLocalIps();
      if (ips.length === 0) return;
      if (!directToken) {
        directToken = crypto.randomBytes(16).toString('hex');
      }
      const endpoints = ips.slice(0, 6).map((ip) => `${ip}:${directPort}`);
      try {
        ws.send(JSON.stringify({ type: 'agent:direct_endpoints', endpoints, token: directToken }));
      } catch {
        // ignore
      }
    };

    const cleanupTimers = () => {
      activeStream = false;
      multiAdminActive = false;
      closeDirectSession();
      if (activeDirectHooks) {
        activeDirectHooks = null;
      }
      inFlightFrames = 0;
      inFlightBytes = 0;
      frameSentEntries.length = 0;
      baselineRttMs = null;
      hasRttSample = false;
      minRttCurWindow = Infinity;
      minRttPrevWindow = Infinity;
      minRttWindowStartedAt = Date.now();
      wanHighRttActive = false;
      lastRttReportAt = 0;
      needsIdleRefinement = false;
      idleUnchangedSinceAt = 0;
      serverCongestedUntil = 0;
      effectiveCongestion = 0;
      congestionHoldUntil = 0;
      streamBusy = false;
      pendingImmediateAfterBusy = false;
      stopConsentPrompt();
      stopBorderOverlay();
      if (directEndpointRetryTimer) clearTimeout(directEndpointRetryTimer);
      if (connectWaitTimer) clearTimeout(connectWaitTimer);
      if (terminateFallbackTimer) clearTimeout(terminateFallbackTimer);
      if (streamTimer) clearTimeout(streamTimer);
      if (streamWatchdogTimer) clearInterval(streamWatchdogTimer);
      if (thumbTimer) clearInterval(thumbTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      if (authWaitTimer) clearTimeout(authWaitTimer);
      directEndpointRetryTimer = null;
      connectWaitTimer = null;
      terminateFallbackTimer = null;
      streamTimer = null;
      streamWatchdogTimer = null;
      thumbTimer = null;
      heartbeatTimer = null;
      keepaliveTimer = null;
      authWaitTimer = null;
    };

    const scheduleReconnect = (reason: string) => {
      if (reconnectScheduled) return;
      reconnectScheduled = true;
      cleanupTimers();
      stopPrimaryProbe();
      updateTrayState('connecting');
      if (intentionalSwitch) {
        intentionalSwitch = false;
        reconnectDelay = 1000;
        setTimeout(() => connect(), 150);
        return;
      }
      failedAttempts++;
      if (currentServerIdx === 0) {
        if (primaryUnreachableSince === null) primaryUnreachableSince = Date.now();
        if (serverPool.length > 1 && Date.now() - primaryUnreachableSince >= failoverDelayMs) {
          currentServerIdx = 1;
          serverUrl = serverPool[currentServerIdx];
          logAgent('WARN', `[failover] Primary unreachable for ${Math.round((Date.now() - primaryUnreachableSince) / 1000)}s; switching to backup server ${serverUrl}`);
          reconnectDelay = 1000;
          setTimeout(() => connect(), 250);
          return;
        }
      } else if (serverPool.length > 1) {
        // Backup failed too: cycle through remaining servers (wrapping back to primary)
        currentServerIdx = (currentServerIdx + 1) % serverPool.length;
        serverUrl = serverPool[currentServerIdx];
        if (currentServerIdx === 0) {
          primaryUnreachableSince = Date.now();
        }
        logAgent('WARN', `[failover] Backup disconnected (${reason}); trying ${currentServerIdx === 0 ? 'primary' : 'backup'} ${serverUrl}`);
      }
      const jitterMs = Math.round(Math.random() * 400);
      const maxDelay = serverPool.length > 1 ? Math.min(30000, Math.max(1000, Math.floor(failoverDelayMs / 2))) : 30000;
      const waitMs = Math.round(Math.min(reconnectDelay, maxDelay) + jitterMs);
      logAgent('WARN', `Disconnected (${reason}); reconnecting to ${serverUrl} in ${waitMs}ms (failures=${failedAttempts})`);
      setTimeout(async () => {
        if (!config.serverUrl && failedAttempts >= 3 && currentServerIdx === 0) {
          const discovered = await discoverServerViaLan();
          if (discovered && !discovered.includes('127.0.0.1')) {
            primaryServerUrl = discovered;
            serverPool = buildServerPool(primaryServerUrl);
            serverUrl = serverPool[0];
          }
        }
        connect();
      }, waitMs);
      reconnectDelay = Math.min(reconnectDelay * 1.5, maxDelay);
    };

    const forceTerminateAndReconnect = (reason: string) => {
      try { ws.terminate(); } catch { /* ignore */ }
      if (!terminateFallbackTimer) {
        terminateFallbackTimer = setTimeout(() => {
          terminateFallbackTimer = null;
          scheduleReconnect(reason);
        }, 1800);
      }
    };

    connectWaitTimer = setTimeout(() => {
      if (ws.readyState === WebSocket.CONNECTING) {
        logAgent('WARN', 'WebSocket connect handshake stalled > 15000ms, forcing reconnect');
        forceTerminateAndReconnect('connect handshake stalled');
      }
    }, 15000);

    const getWanHighRtt = (): boolean => {
      if (isDirectActive() && smoothedRttMs < 50) {
        wanHighRttActive = false;
        return false;
      }
      if (!wanHighRttActive && smoothedRttMs >= 95) {
        wanHighRttActive = true;
      } else if (wanHighRttActive && smoothedRttMs < 65) {
        wanHighRttActive = false;
      }
      return wanHighRttActive;
    };

    const getCongestionLevel = (): number => {
      const now = Date.now();
      const sock = getStreamSocket();
      const baseFloor = Math.max(isDirectActive() ? 5 : 40, baselineRttMs ?? smoothedRttMs);
      const rttBloatMs = Math.max(0, smoothedRttMs - baseFloor);
      let instant = 0;
      if (sock.bufferedAmount > 384 * 1024 || rttBloatMs > 320 || smoothedRttMs > 1200) {
        instant = 2;
      } else if (
        sock.bufferedAmount > 192 * 1024 ||
        now < serverCongestedUntil ||
        rttBloatMs > 160 ||
        smoothedRttMs > 700
      ) {
        instant = 1;
      }
      if (instant >= effectiveCongestion) {
        effectiveCongestion = instant;
        if (instant > 0) {
          congestionHoldUntil = now + (instant >= 2 ? 1000 : 700);
        }
      } else if (now >= congestionHoldUntil) {
        effectiveCongestion = instant;
        if (instant > 0) {
          congestionHoldUntil = now + 600;
        }
      }
      return effectiveCongestion;
    };

    const getMaxInFlight = (curCongestion: number): number => {
      const sock = getStreamSocket();
      if (curCongestion >= 2) return sock.bufferedAmount > 256 * 1024 ? 1 : 2;
      if (curCongestion === 1 || sock.bufferedAmount > 128 * 1024) {
        return Math.min(5, Math.max(2, Math.ceil(smoothedRttMs / 90)));
      }
      if (isDirectActive() && smoothedRttMs < 45) return 3;
      return Math.min(10, Math.max(3, Math.ceil(smoothedRttMs / 42)));
    };

    const canSendMoreInFlight = (curCongestion: number, inputPriority = false): boolean => {
      const maxInFlight = getMaxInFlight(curCongestion) + (inputPriority ? 1 : 0);
      if (inFlightFrames >= maxInFlight) return false;
      const isDirectLowRtt = isDirectActive() && smoothedRttMs < 45;
      const maxBytes =
        curCongestion >= 2
          ? inputPriority ? 128 * 1024 : 80 * 1024
          : curCongestion === 1
            ? inputPriority ? 224 * 1024 : 160 * 1024
            : isDirectLowRtt
              ? inputPriority ? 320 * 1024 : 256 * 1024
              : getWanHighRtt()
                ? inputPriority ? 512 * 1024 : 448 * 1024
                : inputPriority ? 384 * 1024 : 320 * 1024;
      return inFlightFrames === 0 || inFlightBytes < maxBytes;
    };

    let nextScheduledAt = 0;

    const scheduleNextFrame = (delayOverrideMs?: number) => {
      const sock = getStreamSocket();
      if (!activeStream || sock.readyState !== WebSocket.OPEN) return;
      if (streamTimer) {
        clearTimeout(streamTimer);
        streamTimer = null;
      }
      const mon = monitors[activeMonitorIndex] || monitors[0];
      const curCongestion = getCongestionLevel();
      const wanHighRtt = getWanHighRtt();
      const { minIntervalMs } = getQualityParams(activeQuality, mon?.width || 1920, curCongestion, wanHighRtt);
      const maxInFlight = getMaxInFlight(curCongestion);
      const pacedIntervalMs =
        curCongestion === 0 && wanHighRtt
          ? Math.max(minIntervalMs, Math.min(33, Math.round(smoothedRttMs / Math.max(1, maxInFlight))))
          : minIntervalMs;
      const delayMs = typeof delayOverrideMs === 'number' ? delayOverrideMs : pacedIntervalMs;
      nextScheduledAt = Date.now() + delayMs;

      streamTimer = setTimeout(async () => {
        streamTimer = null;
        nextScheduledAt = 0;
        const targetSock = getStreamSocket();
        if (!activeStream || targetSock.readyState !== WebSocket.OPEN || streamBusy) return;

        // Bandwidth-delay-product pacing: pipeline tiles across high-RTT relays without overflowing TCP buffers
        const now = Date.now();
        const curCong = getCongestionLevel();
        if (targetSock.bufferedAmount > 448 * 1024) {
          scheduleNextFrame(35);
          return;
        }
        const staleTimeoutMs = Math.max(1200, smoothedRttMs * 2.8);
        if (!canSendMoreInFlight(curCong)) {
          if (now - lastFrameSentAt < staleTimeoutMs) {
            scheduleNextFrame(10);
            return;
          }
          const popped = frameSentEntries.shift();
          if (popped) inFlightBytes = Math.max(0, inFlightBytes - popped.bytes);
          inFlightFrames = frameSentEntries.length;
        }

        const captureStart = Date.now();
        const congestionLevel = getCongestionLevel();
        const isWanHighRtt = getWanHighRtt();
        const activeMon = monitors[activeMonitorIndex] || monitors[0];
        const monW = activeMon?.width || 1920;
        const { minIntervalMs: targetIntervalMs } = getQualityParams(activeQuality, monW, congestionLevel, isWanHighRtt);
        const curMaxInFlight = getMaxInFlight(congestionLevel);
        const effectiveIntervalMs =
          congestionLevel === 0 && isWanHighRtt
            ? Math.max(targetIntervalMs, Math.min(33, Math.round(smoothedRttMs / Math.max(1, curMaxInFlight))))
            : targetIntervalMs;

        const doIdleRefine =
          needsIdleRefinement &&
          idleUnchangedSinceAt > 0 &&
          captureStart - idleUnchangedSinceAt >= 320 &&
          inFlightFrames <= 1 &&
          congestionLevel === 0 &&
          targetSock.bufferedAmount < 64 * 1024;

        streamBusy = true;
        let rescheduleImmediately = false;
        let nextDelayOverride: number | null = null;
        try {
          const capturedMonitor = activeMonitorIndex;
          const keyIntervalMs = allowDirtyFrames ? 30000 : 10000;
          const wantKey = forceNextKeyFrame || doIdleRefine || !allowDirtyFrames || captureStart - lastKeyFrameAt >= keyIntervalMs;
          const cap = await captureMonitorBinary(capturedMonitor, activeQuality, wantKey, congestionLevel, allowDirtyFrames, monW, isWanHighRtt, doIdleRefine, hideRemoteCursor);
          const sendSock = getStreamSocket();
          if (!activeStream || sendSock.readyState !== WebSocket.OPEN) return;
          if (capturedMonitor !== activeMonitorIndex) {
            rescheduleImmediately = true;
            return;
          }

          const capElapsedMs = Date.now() - captureStart;
          const flushStreamStats = (sentDirect: boolean, curCong: number) => {
            const nowS = Date.now();
            const spanMs = nowS - statsWindowStartedAt;
            if (spanMs >= 3000 && ws.readyState === WebSocket.OPEN) {
              const sec = Math.max(0.1, spanMs / 1000);
              const avgCap = statsFramesSent + statsUnchanged > 0 ? Math.round(statsTotalCapMs / (statsFramesSent + statsUnchanged)) : 0;
              const avgKb = statsFramesSent > 0 ? Math.round((statsTotalBytes / statsFramesSent / 1024) * 10) / 10 : 0;
              const avgRects = statsFramesSent > 0 ? Math.round((statsTotalRects / statsFramesSent) * 10) / 10 : 0;
              const fullPct = statsFramesSent > 0 ? Math.round((statsFullFrames * 100) / statsFramesSent) : 0;
              try {
                ws.send(JSON.stringify({
                  type: 'agent:stream_stats',
                  version: AGENT_VERSION,
                  mode: winCaptureDaemon.getMode(),
                  captureEngine: winCaptureDaemon.getMode(),
                  rawCapMs: winCaptureDaemon.getLastCapMs(),
                  fallbackReason: winCaptureDaemon.getLastFallbackReason() || undefined,
                  cursorHidden: hideRemoteCursor ? winCaptureDaemon.isCursorSuppressed() : false,
                  direct: sentDirect,
                  fps: Math.round((statsFramesSent / sec) * 10) / 10,
                  unchanged: statsUnchanged,
                  avgCapMs: avgCap,
                  maxCapMs: statsMaxCapMs,
                  avgKb,
                  avgRects,
                  fullPct,
                  rttMs: smoothedRttMs,
                  cong: curCong,
                  inFlight: inFlightFrames,
                  quality: activeQuality,
                }));
              } catch {
                // ignore
              }
              statsWindowStartedAt = nowS;
              statsFramesSent = 0;
              statsUnchanged = 0;
              statsFullFrames = 0;
              statsTotalBytes = 0;
              statsTotalCapMs = 0;
              statsTotalRects = 0;
              statsMaxCapMs = 0;
            }
          };

          if (cap && cap.unchanged) {
            consecutiveNullCaptures = 0;
            statsUnchanged++;
            statsTotalCapMs += capElapsedMs;
            if (capElapsedMs > statsMaxCapMs) statsMaxCapMs = capElapsedMs;
            flushStreamStats(isDirectActive(), congestionLevel);
            if (idleUnchangedSinceAt === 0) idleUnchangedSinceAt = captureStart;
            nextDelayOverride = congestionLevel > 0 ? 28 : 16;
            return;
          }

          const sendDirect = sendSock === directAdminWs;
          const idLen = sendDirect ? machineIdBuf.length : 0;

          if (cap && cap.rects && cap.rects.length > 0) {
            consecutiveNullCaptures = 0;
            idleUnchangedSinceAt = 0;
            const w = cap.width || monW;
            const h = cap.height || activeMon?.height || 1080;
            let totalBatchBytes = 0;
            let batchArea = 0;
            try {
              for (const r of cap.rects) {
                if (!r.jpegBuffer || r.jpegBuffer.length === 0) continue;
                const pkt = Buffer.allocUnsafe(39 + idLen + r.jpegBuffer.length);
                pkt[0] = 0x41; // A
                pkt[1] = 0x4c; // L
                pkt[2] = 0x46; // F
                pkt[3] = 0x32; // 2
                pkt[4] = capturedMonitor & 0xff;
                pkt.writeUInt16LE(idLen, 5);
                pkt.writeUInt32LE(w >>> 0, 7);
                pkt.writeUInt32LE(h >>> 0, 11);
                pkt.writeDoubleLE(captureStart, 15);
                pkt.writeUInt32LE(r.rectX >>> 0, 23);
                pkt.writeUInt32LE(r.rectY >>> 0, 27);
                pkt.writeUInt32LE(r.rectW >>> 0, 31);
                pkt.writeUInt32LE(r.rectH >>> 0, 35);
                if (idLen > 0) machineIdBuf.copy(pkt, 39);
                r.jpegBuffer.copy(pkt, 39 + idLen);
                sendSock.send(pkt, { binary: true });
                totalBatchBytes += pkt.length;
                batchArea += r.rectW * r.rectH;
              }
              if (totalBatchBytes > 0) {
                needsIdleRefinement = congestionLevel > 0 || batchArea * 100 >= w * h * 35;
                statsFramesSent++;
                statsTotalBytes += totalBatchBytes;
                statsTotalCapMs += capElapsedMs;
                statsTotalRects += cap.rects.length;
                if (capElapsedMs > statsMaxCapMs) statsMaxCapMs = capElapsedMs;
                flushStreamStats(sendDirect, congestionLevel);
                if (!loggedFirstFrameThisAttach) {
                  loggedFirstFrameThisAttach = true;
                  logAgent('INFO', `First session frame sent (${w}x${h}, rects=${cap.rects.length}, bytes=${totalBatchBytes}, direct=${sendDirect}, capMs=${capElapsedMs}, mode=${winCaptureDaemon.getMode()})`);
                }
                lastFrameSentAt = Date.now();
                frameSentEntries.push({ ts: captureStart, bytes: totalBatchBytes });
                inFlightBytes += totalBatchBytes;
                if (frameSentEntries.length > 20) {
                  const dropped = frameSentEntries.shift();
                  if (dropped) inFlightBytes = Math.max(0, inFlightBytes - dropped.bytes);
                }
                inFlightFrames = frameSentEntries.length;
              }
            } catch {
              nextDelayOverride = 50;
            }
          } else if (cap && cap.jpegBuffer && cap.jpegBuffer.length > 0) {
            consecutiveNullCaptures = 0;
            idleUnchangedSinceAt = 0;
            const w = cap.width || monW;
            const h = cap.height || activeMon?.height || 1080;
            const rx = cap.rectX ?? 0;
            const ry = cap.rectY ?? 0;
            const rw = cap.rectW ?? w;
            const rh = cap.rectH ?? h;
            const isFull = rx === 0 && ry === 0 && rw === w && rh === h;
            if (isFull) {
              forceNextKeyFrame = false;
              lastKeyFrameAt = captureStart;
            }
            if (doIdleRefine) {
              needsIdleRefinement = false;
            } else if (congestionLevel > 0 || (rw * rh * 100 >= w * h * 35)) {
              needsIdleRefinement = true;
            } else {
              needsIdleRefinement = false;
            }

            let pkt: Buffer;
            if (isFull) {
              pkt = Buffer.allocUnsafe(23 + idLen + cap.jpegBuffer.length);
              pkt[0] = 0x41; // A
              pkt[1] = 0x4c; // L
              pkt[2] = 0x46; // F
              pkt[3] = 0x31; // 1
              pkt[4] = capturedMonitor & 0xff;
              pkt.writeUInt16LE(idLen, 5);
              pkt.writeUInt32LE(w >>> 0, 7);
              pkt.writeUInt32LE(h >>> 0, 11);
              pkt.writeDoubleLE(captureStart, 15);
              if (idLen > 0) machineIdBuf.copy(pkt, 23);
              cap.jpegBuffer.copy(pkt, 23 + idLen);
            } else {
              pkt = Buffer.allocUnsafe(39 + idLen + cap.jpegBuffer.length);
              pkt[0] = 0x41; // A
              pkt[1] = 0x4c; // L
              pkt[2] = 0x46; // F
              pkt[3] = 0x32; // 2
              pkt[4] = capturedMonitor & 0xff;
              pkt.writeUInt16LE(idLen, 5);
              pkt.writeUInt32LE(w >>> 0, 7);
              pkt.writeUInt32LE(h >>> 0, 11);
              pkt.writeDoubleLE(captureStart, 15);
              pkt.writeUInt32LE(rx >>> 0, 23);
              pkt.writeUInt32LE(ry >>> 0, 27);
              pkt.writeUInt32LE(rw >>> 0, 31);
              pkt.writeUInt32LE(rh >>> 0, 35);
              if (idLen > 0) machineIdBuf.copy(pkt, 39);
              cap.jpegBuffer.copy(pkt, 39 + idLen);
            }

            try {
              sendSock.send(pkt, { binary: true });
              statsFramesSent++;
              if (isFull) statsFullFrames++;
              statsTotalBytes += pkt.length;
              statsTotalCapMs += capElapsedMs;
              statsTotalRects += 1;
              if (capElapsedMs > statsMaxCapMs) statsMaxCapMs = capElapsedMs;
              flushStreamStats(sendDirect, congestionLevel);
              if (!loggedFirstFrameThisAttach) {
                loggedFirstFrameThisAttach = true;
                logAgent('INFO', `First session frame sent (${w}x${h}, isFull=${isFull}, bytes=${cap.jpegBuffer.length}, direct=${sendDirect}, capMs=${capElapsedMs}, mode=${winCaptureDaemon.getMode()})`);
              }
              lastFrameSentAt = Date.now();
              frameSentEntries.push({ ts: captureStart, bytes: pkt.length });
              inFlightBytes += pkt.length;
              if (frameSentEntries.length > 20) {
                const dropped = frameSentEntries.shift();
                if (dropped) inFlightBytes = Math.max(0, inFlightBytes - dropped.bytes);
              }
              inFlightFrames = frameSentEntries.length;
            } catch {
              nextDelayOverride = 50;
            }
          } else {
            consecutiveNullCaptures++;
            if (consecutiveNullCaptures === 1 || consecutiveNullCaptures % 15 === 0) {
              logAgent('WARN', `Capture returned empty/null frame (streak=${consecutiveNullCaptures}, monitor=${capturedMonitor})`);
            }
            nextDelayOverride = 40;
          }
        } catch {
          nextDelayOverride = 50;
        } finally {
          streamBusy = false;
          const postSock = getStreamSocket();
          if (activeStream && postSock.readyState === WebSocket.OPEN) {
            if (rescheduleImmediately) {
              pendingImmediateAfterBusy = false;
              scheduleNextFrame(0);
            } else if (pendingImmediateAfterBusy) {
              pendingImmediateAfterBusy = false;
              scheduleNextFrame(4);
            } else if (nextDelayOverride !== null) {
              scheduleNextFrame(nextDelayOverride);
            } else {
              const elapsed = Date.now() - captureStart;
              scheduleNextFrame(Math.max(2, effectiveIntervalMs - elapsed));
            }
          } else {
            pendingImmediateAfterBusy = false;
          }
        }
      }, delayMs);
    };

    const handleFrameAckMsg = (ackTs: number, ackCongested: boolean) => {
      let rttSample: number | null = null;
      if (ackTs > 1e12) {
        rttSample = Math.max(2, Math.min(2500, Date.now() - ackTs));
        while (frameSentEntries.length > 0 && frameSentEntries[0].ts <= ackTs) {
          const acked = frameSentEntries.shift();
          if (acked) inFlightBytes = Math.max(0, inFlightBytes - acked.bytes);
        }
        inFlightFrames = frameSentEntries.length;
      } else {
        const popped = frameSentEntries.shift();
        if (popped) {
          inFlightBytes = Math.max(0, inFlightBytes - popped.bytes);
          rttSample = Math.max(2, Math.min(2500, Date.now() - popped.ts));
        }
        inFlightFrames = frameSentEntries.length;
      }
      if (rttSample !== null) {
        const nowRtt = Date.now();
        if (nowRtt - minRttWindowStartedAt >= 25000) {
          minRttPrevWindow = minRttCurWindow;
          minRttCurWindow = rttSample;
          minRttWindowStartedAt = nowRtt;
        } else if (rttSample < minRttCurWindow) {
          minRttCurWindow = rttSample;
        }
        const windowedMin = Math.min(minRttPrevWindow, minRttCurWindow);
        baselineRttMs = Number.isFinite(windowedMin) ? Math.min(450, windowedMin) : rttSample;
        if (!hasRttSample) {
          hasRttSample = true;
          smoothedRttMs = rttSample;
        } else {
          smoothedRttMs = Math.round(smoothedRttMs * 0.72 + rttSample * 0.28);
        }
        if (nowRtt - lastRttReportAt >= 900 && ws.readyState === WebSocket.OPEN) {
          lastRttReportAt = nowRtt;
          ws.send(JSON.stringify({ type: 'agent:session_rtt', rttMs: smoothedRttMs }));
        }
      }
      if (ackCongested) {
        serverCongestedUntil = Math.max(serverCongestedUntil, Date.now() + 900);
      }
      const curCongestion = getCongestionLevel();
      if (activeStream && !streamBusy && !streamTimer && canSendMoreInFlight(curCongestion)) {
        const elapsed = Date.now() - lastFrameSentAt;
        const mon = monitors[activeMonitorIndex] || monitors[0];
        const { minIntervalMs } = getQualityParams(activeQuality, mon?.width || 1920, curCongestion, getWanHighRtt());
        const remaining = Math.max(0, minIntervalMs - elapsed);
        scheduleNextFrame(remaining);
      }
    };

    const handleSessionConfigMsg = (cfg: Record<string, unknown>) => {
      let changed = false;
      if (typeof cfg.monitorIndex === 'number' && cfg.monitorIndex !== activeMonitorIndex) {
        activeMonitorIndex = cfg.monitorIndex;
        updateBorderOverlay(activeMonitorIndex);
        changed = true;
      }
      if (typeof cfg.quality === 'string' && cfg.quality !== activeQuality) {
        activeQuality = cfg.quality as QualityPreset;
        changed = true;
      }
      if (typeof cfg.allowDirty === 'boolean' && cfg.allowDirty !== allowDirtyFrames) {
        allowDirtyFrames = cfg.allowDirty;
        changed = true;
      }
      if (typeof cfg.hideRemoteCursor === 'boolean' && cfg.hideRemoteCursor !== hideRemoteCursor) {
        hideRemoteCursor = cfg.hideRemoteCursor;
        if (hideRemoteCursor && winCaptureDaemon.getMode() === 'ps1') {
          logAgent('WARN', 'Predictive cursor requested, but remote cursor suppression is unavailable in PowerShell capture fallback');
        }
        changed = true;
      }
      if (typeof cfg.multiAdmin === 'boolean' && cfg.multiAdmin !== multiAdminActive) {
        multiAdminActive = cfg.multiAdmin;
        if (multiAdminActive) {
          closeDirectSession();
          changed = true;
        } else if (activeStream) {
          publishDirectEndpoints();
        }
      }
      if (changed) {
        inFlightFrames = 0;
        inFlightBytes = 0;
        frameSentEntries.length = 0;
        forceNextKeyFrame = true;
        if (activeStream && !streamBusy) {
          scheduleNextFrame(0);
        }
      }
    };

    const handleKeyframeRequestMsg = () => {
      forceNextKeyFrame = true;
      if (getStreamSocket().bufferedAmount < 512 * 1024) {
        inFlightFrames = 0;
        inFlightBytes = 0;
        frameSentEntries.length = 0;
        if (activeStream && !streamBusy) {
          scheduleNextFrame(0);
        }
      }
    };

    const handleInputMsg = (event: RemoteInputEvent) => {
      if (!loggedFirstInputThisAttach) {
        loggedFirstInputThisAttach = true;
        logAgent('INFO', `First remote input received (type=${event.type})`);
      }
      handleRemoteInput(event, monitors, (text) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'agent:clipboard', text }));
        }
      });
      if (!activeStream) return;
      const isActionInput = event.type !== 'mousemove';
      if (streamBusy) {
        if (isActionInput) pendingImmediateAfterBusy = true;
        return;
      }
      const nowTs = Date.now();
      const targetSock = getStreamSocket();
      const curCong = getCongestionLevel();
      if (
        canSendMoreInFlight(curCong, isActionInput) &&
        targetSock.bufferedAmount < 128 * 1024 &&
        (isActionInput || (nowTs >= serverCongestedUntil && nextScheduledAt - nowTs > 18))
      ) {
        scheduleNextFrame(isActionInput ? 4 : 12);
      }
    };

    activeDirectHooks = {
      onDirectAttach: () => {
        inFlightFrames = 0;
        inFlightBytes = 0;
        frameSentEntries.length = 0;
        baselineRttMs = null;
        hasRttSample = false;
        minRttCurWindow = Infinity;
        minRttPrevWindow = Infinity;
        minRttWindowStartedAt = Date.now();
        smoothedRttMs = 10;
        lastRttReportAt = 0;
        wanHighRttActive = false;
        effectiveCongestion = 0;
        congestionHoldUntil = 0;
        serverCongestedUntil = 0;
        needsIdleRefinement = false;
        idleUnchangedSinceAt = 0;
        forceNextKeyFrame = true;
        if (activeStream) {
          scheduleNextFrame(0);
        }
      },
      onDirectDetach: () => {
        inFlightFrames = 0;
        inFlightBytes = 0;
        frameSentEntries.length = 0;
        baselineRttMs = null;
        hasRttSample = false;
        minRttCurWindow = Infinity;
        minRttPrevWindow = Infinity;
        minRttWindowStartedAt = Date.now();
        smoothedRttMs = 115;
        lastRttReportAt = 0;
        needsIdleRefinement = false;
        idleUnchangedSinceAt = 0;
        forceNextKeyFrame = true;
        if (activeStream && ws.readyState === WebSocket.OPEN) {
          scheduleNextFrame(0);
        }
      },
      onFrameAck: handleFrameAckMsg,
      onRemoteInput: handleInputMsg,
      onSessionConfig: handleSessionConfigMsg,
      onRequestKeyframe: handleKeyframeRequestMsg,
    };

    ws.on('pong', () => {
      lastActivityAt = Date.now();
    });

    ws.on('ping', () => {
      lastActivityAt = Date.now();
    });

    ws.on('open', () => {
      if (connectWaitTimer) {
        clearTimeout(connectWaitTimer);
        connectWaitTimer = null;
      }
      lastActivityAt = Date.now();
      try {
        const sock = (ws as unknown as { _socket?: { setNoDelay?: (v: boolean) => void; setKeepAlive?: (e: boolean, d: number) => void } })._socket;
        sock?.setNoDelay?.(true);
        sock?.setKeepAlive?.(true, 15000);
      } catch {
        // ignore
      }
      reconnectDelay = 2000;
      failedAttempts = 0;

      if (authWaitTimer) clearTimeout(authWaitTimer);
      authWaitTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) {
          logAgent('WARN', 'Auth handshake timeout waiting for server:auth_ok, terminating socket');
          forceTerminateAndReconnect('auth handshake timeout');
        }
      }, 12000);

      if (keepaliveTimer) clearInterval(keepaliveTimer);
      keepaliveTimer = setInterval(() => {
        if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
          scheduleReconnect('socket closing/closed without close event');
          return;
        }
        if (ws.readyState !== WebSocket.OPEN) return;
        const silentMs = Date.now() - lastActivityAt;
        if (silentMs > 35000) {
          logAgent('WARN', `No WebSocket activity/pong for ${silentMs}ms, terminating half-open socket`);
          forceTerminateAndReconnect('keepalive silent > 35000ms');
          return;
        }
        try {
          ws.ping();
        } catch {
          forceTerminateAndReconnect('ws.ping failed');
        }
      }, 12000);

      void getActiveWindowsUserAsync().then((activeUser) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            type: 'agent:auth',
            enrollmentKey: config.enrollmentKey || '',
            machineId,
            accessCode: currentAccessCode || undefined,
            hostname: os.hostname(),
            groupName: config.groupName,
            os: `${os.type()} ${os.release()}`,
            arch: os.arch(),
            localIp: getLocalIp(),
            windowsUser: activeUser,
            agentVersion: AGENT_VERSION,
            protocolVersion: AGENT_PROTOCOL_VERSION,
            monitors,
            locked,
          })
        );
      });
      void detectMonitorsAsync().then((fresh) => {
        if (fresh && fresh.length > 0) monitors = fresh;
      });
    });

    ws.on('message', async (raw) => {
      lastActivityAt = Date.now();
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      } catch {
        return;
      }

      switch (msg.type) {
        case 'server:auth_error': {
          if (authWaitTimer) {
            clearTimeout(authWaitTimer);
            authWaitTimer = null;
          }
          const errText = typeof msg.error === 'string' && msg.error ? msg.error : 'Autenticação recusada pelo servidor.';
          logAgent('ERROR', `Server rejected agent auth: ${errText}`);
          updateTrayState('connecting');
          reconnectDelay = Math.max(reconnectDelay, 10000);
          break;
        }

        case 'server:auth_ok': {
          if (authWaitTimer) {
            clearTimeout(authWaitTimer);
            authWaitTimer = null;
          }
          if (
            typeof msg.minAgentProtocolVersion === 'number' &&
            msg.minAgentProtocolVersion > AGENT_PROTOCOL_VERSION
          ) {
            logAgent(
              'ERROR',
              `Incompatible protocol: server requires >=${msg.minAgentProtocolVersion}, agent is v${AGENT_VERSION} (protocol=${AGENT_PROTOCOL_VERSION}). Reinstall updated agent.`
            );
            updateTrayState('connecting');
            ws.close(4004, 'Agent protocol outdated');
            break;
          }
          logAgent('INFO', `Authenticated with server (machineId=${machineId}, version=${AGENT_VERSION}, protocol=${AGENT_PROTOCOL_VERSION}, role=${currentServerIdx === 0 ? 'primary' : 'backup'}, accessCode=${typeof msg.accessCode === 'string' ? msg.accessCode : currentAccessCode})`);
          if (currentServerIdx === 0) {
            primaryUnreachableSince = null;
            stopPrimaryProbe();
          } else {
            startPrimaryProbeIfOnBackup();
          }
          if (msg.failoverConfig && typeof msg.failoverConfig === 'object') {
            const fc = msg.failoverConfig as { backupServerUrls?: unknown; failoverDelayMs?: unknown; primaryDwellMs?: unknown };
            if (Array.isArray(fc.backupServerUrls)) {
              persistFailoverConfig(
                fc.backupServerUrls.map((u) => String(u)),
                Number(fc.failoverDelayMs || failoverDelayMs),
                Number(fc.primaryDwellMs || primaryDwellMs)
              );
              if (currentServerIdx > 0) startPrimaryProbeIfOnBackup();
            }
          }
          if (typeof msg.accessCode === 'string' && msg.accessCode) {
            const saved = saveAccessCode(msg.accessCode);
            if (saved) currentAccessCode = saved;
          }
          // Phase 3: clear rollback watchdog on successful auth or report prior rollback
          if (rollbackWatchdog) {
            clearTimeout(rollbackWatchdog);
            rollbackWatchdog = null;
          }
          const postAuthUpdState = readUpdateState();
          if (postAuthUpdState?.status === 'verifying') {
            writeUpdateState(null);
            ws.send(JSON.stringify({
              type: 'agent:update_status',
              status: 'ok',
              targetVersion: AGENT_VERSION,
              message: `Atualizado de v${postAuthUpdState.fromVersion} para v${AGENT_VERSION} e autenticado com sucesso.`,
            }));
          } else if (postAuthUpdState?.status === 'rollback') {
            writeUpdateState(null);
            ws.send(JSON.stringify({
              type: 'agent:update_status',
              status: 'rollback',
              targetVersion: postAuthUpdState.toVersion,
              message: postAuthUpdState.reason || `Rollback automático para v${AGENT_VERSION}.`,
            }));
          }
          updateTrayState(activeStream ? 'session' : 'online', lastTrayAdmin);
          let hbTick = 0;
          heartbeatTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            hbTick++;
            if (hbTick % 4 === 1 && !activeStream) {
              void detectMonitorsAsync().then((fresh) => {
                if (fresh && fresh.length > 0) monitors = fresh;
              });
            }
            void getActiveWindowsUserAsync().then((activeUser) => {
              if (ws.readyState !== WebSocket.OPEN) return;
              const disk = getCachedDiskStats();
              ws.send(
                JSON.stringify({
                  type: 'agent:heartbeat',
                  hostname: os.hostname(),
                  localIp: getLocalIp(),
                  macAddress: getPrimaryMacAddress(),
                  freeDiskGb: disk?.freeDiskGb ?? null,
                  totalDiskGb: disk?.totalDiskGb ?? null,
                  diskUsedPct: disk?.diskUsedPct ?? null,
                  uptimeSec: Math.floor(os.uptime()),
                  windowsUser: activeUser,
                  agentVersion: AGENT_VERSION,
                  monitors,
                  locked,
                })
              );
            });
          }, 15000);

          const emitThumb = async () => {
            if (ws.readyState !== WebSocket.OPEN || activeStream) return;
            const thumb = await captureMonitorFrame(0, 'low');
            if (thumb && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'agent:thumbnail', dataUrl: thumb }));
            }
          };
          void emitThumb();
          thumbTimer = setInterval(() => void emitThumb(), config.thumbnailIntervalMs || 10000);
          if (streamWatchdogTimer) clearInterval(streamWatchdogTimer);
          streamWatchdogTimer = setInterval(() => {
            if (activeStream && !streamBusy && !streamTimer && getStreamSocket().readyState === WebSocket.OPEN) {
              scheduleNextFrame(0);
            }
          }, 800);
          break;
        }

        case 'server:session_attach': {
          activeMonitorIndex = Number(msg.monitorIndex || 0);
          activeQuality = (msg.quality as QualityPreset) || 'balanced';
          allowDirtyFrames = typeof msg.allowDirty === 'boolean' ? msg.allowDirty : true;
          hideRemoteCursor = Boolean(msg.hideRemoteCursor);
          multiAdminActive = Boolean(msg.multiAdmin);
          if (multiAdminActive) closeDirectSession();
          const requireConsent = Boolean(msg.requireConsent);
          const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
          const adminName = typeof msg.adminName === 'string' ? msg.adminName : 'Administrador';
          logAgent('INFO', `Session attach received (admin=${adminName}, monitor=${activeMonitorIndex}, quality=${activeQuality}, allowDirty=${allowDirtyFrames}, hideCursor=${hideRemoteCursor}, consent=${requireConsent}, multiAdmin=${multiAdminActive})`);

          const startActiveStreaming = () => {
            inFlightFrames = 0;
            inFlightBytes = 0;
            frameSentEntries.length = 0;
            baselineRttMs = null;
            hasRttSample = false;
            minRttCurWindow = Infinity;
            minRttPrevWindow = Infinity;
            minRttWindowStartedAt = Date.now();
            smoothedRttMs = isDirectActive() ? 10 : 115;
            wanHighRttActive = !isDirectActive();
            needsIdleRefinement = false;
            idleUnchangedSinceAt = 0;
            forceNextKeyFrame = true;
            loggedFirstFrameThisAttach = false;
            loggedFirstInputThisAttach = false;
            consecutiveNullCaptures = 0;
            statsWindowStartedAt = Date.now();
            statsFramesSent = 0;
            statsUnchanged = 0;
            statsFullFrames = 0;
            statsTotalBytes = 0;
            statsTotalCapMs = 0;
            statsTotalRects = 0;
            statsMaxCapMs = 0;
            pendingImmediateAfterBusy = false;
            activeStream = true;
            updateTrayState('session', adminName);
            startBorderOverlay(activeMonitorIndex);
            publishDirectEndpoints();
            setTimeout(() => {
              if (activeStream && !multiAdminActive && !isDirectActive()) {
                publishDirectEndpoints();
              }
            }, 3500);
            scheduleNextFrame(0);
          };

          if (requireConsent && sessionId) {
            startConsentPrompt(sessionId, adminName, (accepted, reason) => {
              if (ws.readyState !== WebSocket.OPEN) return;
              ws.send(
                JSON.stringify({
                  type: 'agent:session_consent',
                  sessionId,
                  accepted,
                  reason,
                })
              );
              if (accepted) {
                startActiveStreaming();
              }
            });
          } else {
            stopConsentPrompt();
            startActiveStreaming();
          }
          break;
        }

        case 'server:session_config': {
          handleSessionConfigMsg(msg);
          break;
        }

        case 'server:request_keyframe': {
          handleKeyframeRequestMsg();
          break;
        }

        case 'server:congestion': {
          const durationMs = Math.min(3000, Math.max(400, Number(msg.durationMs) || 1200));
          serverCongestedUntil = Math.max(serverCongestedUntil, Date.now() + durationMs);
          break;
        }

        case 'server:frame_ack': {
          handleFrameAckMsg(typeof msg.ts === 'number' ? msg.ts : 0, msg.congested === true);
          break;
        }

        case 'server:session_detach': {
          logAgent('INFO', 'Session detach received; stopping capture stream');
          stopConsentPrompt();
          activeStream = false;
          multiAdminActive = false;
          pendingImmediateAfterBusy = false;
          closeDirectSession();
          inFlightFrames = 0;
          inFlightBytes = 0;
          frameSentEntries.length = 0;
          stopBorderOverlay();
          updateTrayState('online');
          if (streamTimer) clearTimeout(streamTimer);
          streamTimer = null;
          if (pendingUpdatePayload) {
            const queued = pendingUpdatePayload;
            pendingUpdatePayload = null;
            setTimeout(() => {
              if (!activeStream && ws.readyState === WebSocket.OPEN) {
                void applyPendingAgentUpdate(ws, queued);
              } else {
                pendingUpdatePayload = queued;
              }
            }, 1500);
          }
          break;
        }

        case 'server:update_agent': {
          void applyPendingAgentUpdate(ws, msg);
          break;
        }

        case 'server:failover_config': {
          const backups = Array.isArray(msg.backupServerUrls)
            ? msg.backupServerUrls.map((u) => String(u))
            : [];
          persistFailoverConfig(
            backups,
            Number(msg.failoverDelayMs || failoverDelayMs),
            Number(msg.primaryDwellMs || primaryDwellMs)
          );
          logAgent('INFO', `[failover] Updated backup server list (${backups.length} entries)`);
          if (currentServerIdx > 0) startPrimaryProbeIfOnBackup();
          break;
        }

        case 'server:send_wol': {
          const targetMac = String(msg.macAddress || '');
          const broadcastAddr = typeof msg.broadcastIp === 'string' && msg.broadcastIp ? msg.broadcastIp : '255.255.255.255';
          void sendWolMagicPacketLocal(targetMac, broadcastAddr).then((ok) => {
            logAgent('INFO', `[wol] Sent magic packet for ${targetMac} via ${broadcastAddr} ok=${ok}`);
          });
          break;
        }

        case 'server:playbook_run': {
          const runId = String(msg.runId || '');
          const script = String(msg.script || '');
          const timeoutMs = Math.max(5_000, Math.min(600_000, Number(msg.timeoutSec || 60) * 1000));
          if (!runId || !script) break;
          if (process.platform !== 'win32') {
            ws.send(JSON.stringify({
              type: 'agent:playbook_result',
              runId,
              status: 'error',
              outputSummary: 'Playbooks PowerShell requerem estação Windows.',
            }));
            break;
          }
          const encodedCmd = Buffer.from(script, 'utf16le').toString('base64');
          execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedCmd],
            { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
            (err, stdout, stderr) => {
              if (ws.readyState !== WebSocket.OPEN) return;
              const combined = `${stdout || ''}${stderr ? `\n${stderr}` : ''}`.trim().slice(0, 1000);
              const isTimeout = Boolean((err as { killed?: boolean } | null)?.killed);
              ws.send(
                JSON.stringify({
                  type: 'agent:playbook_result',
                  runId,
                  status: err ? (isTimeout ? 'timeout' : 'error') : 'ok',
                  outputSummary: combined || (err ? err.message : 'Concluído com sucesso.'),
                })
              );
            }
          );
          break;
        }

        case 'server:input': {
          const event = msg.event as RemoteInputEvent;
          if (event) {
            handleInputMsg(event);
          }
          break;
        }

        case 'server:fs_list': {
          const listing = listDirectory(typeof msg.path === 'string' ? msg.path : undefined);
          ws.send(
            JSON.stringify({
              type: 'agent:fs_list_result',
              requestId: msg.requestId,
              targetAdminId: msg.targetAdminId,
              ...listing,
            })
          );
          break;
        }

        case 'server:fs_download': {
          const filePath = String(msg.path || '');
          const requestId = msg.requestId;
          const targetAdminId = msg.targetAdminId;
          try {
            const stat = fs.statSync(filePath);
            if (stat.isDirectory()) {
              throw new Error('Não é possível baixar uma pasta diretamente.');
            }
            if (stat.size > MAX_TRANSFER_BYTES) {
              throw new Error('Arquivo excede o limite de 20 MB por transferência.');
            }
            const buf = fs.readFileSync(filePath);
            ws.send(
              JSON.stringify({
                type: 'agent:fs_download_result',
                requestId,
                targetAdminId,
                filePath,
                fileName: path.basename(filePath),
                dataBase64: buf.toString('base64'),
                size: stat.size,
              })
            );
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'agent:fs_download_result',
                requestId,
                targetAdminId,
                filePath,
                fileName: path.basename(filePath),
                dataBase64: '',
                size: 0,
                error: err instanceof Error ? err.message : 'Erro ao ler arquivo.',
              })
            );
          }
          break;
        }

        case 'server:fs_upload': {
          const dirPath = String(msg.dirPath || os.homedir());
          const fileName = path.basename(String(msg.fileName || 'arquivo.bin'));
          const dataBase64 = String(msg.dataBase64 || '');
          const destPath = path.join(path.resolve(dirPath), fileName);
          try {
            const buf = Buffer.from(dataBase64, 'base64');
            if (buf.length > MAX_TRANSFER_BYTES) {
              throw new Error('Arquivo excede o limite de 20 MB.');
            }
            fs.writeFileSync(destPath, buf);
            ws.send(
              JSON.stringify({
                type: 'agent:fs_action_result',
                requestId: msg.requestId,
                targetAdminId: msg.targetAdminId,
                action: 'upload',
                path: destPath,
                ok: true,
              })
            );
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'agent:fs_action_result',
                requestId: msg.requestId,
                targetAdminId: msg.targetAdminId,
                action: 'upload',
                path: destPath,
                ok: false,
                error: err instanceof Error ? err.message : 'Falha ao gravar arquivo.',
              })
            );
          }
          break;
        }

        case 'server:fs_delete': {
          const targetPath = String(msg.path || '');
          try {
            fs.rmSync(targetPath, { recursive: true, force: false });
            ws.send(
              JSON.stringify({
                type: 'agent:fs_action_result',
                requestId: msg.requestId,
                targetAdminId: msg.targetAdminId,
                action: 'delete',
                path: targetPath,
                ok: true,
              })
            );
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'agent:fs_action_result',
                requestId: msg.requestId,
                targetAdminId: msg.targetAdminId,
                action: 'delete',
                path: targetPath,
                ok: false,
                error: err instanceof Error ? err.message : 'Falha ao excluir item.',
              })
            );
          }
          break;
        }

        case 'server:fs_mkdir': {
          const dirPath = String(msg.path || '');
          try {
            fs.mkdirSync(dirPath, { recursive: true });
            ws.send(
              JSON.stringify({
                type: 'agent:fs_action_result',
                requestId: msg.requestId,
                targetAdminId: msg.targetAdminId,
                action: 'mkdir',
                path: dirPath,
                ok: true,
              })
            );
          } catch (err) {
            ws.send(
              JSON.stringify({
                type: 'agent:fs_action_result',
                requestId: msg.requestId,
                targetAdminId: msg.targetAdminId,
                action: 'mkdir',
                path: dirPath,
                ok: false,
                error: err instanceof Error ? err.message : 'Falha ao criar pasta.',
              })
            );
          }
          break;
        }

        case 'server:fs_open': {
          const targetPath = String(msg.path || '');
          if (process.platform === 'win32') {
            execFile('powershell.exe', ['-NoProfile', '-Command', 'Start-Process', '-FilePath', targetPath], () => {});
          } else {
            execFile('xdg-open', [targetPath], () => {});
          }
          ws.send(
            JSON.stringify({
              type: 'agent:fs_action_result',
              requestId: msg.requestId,
              targetAdminId: msg.targetAdminId,
              action: 'open',
              path: targetPath,
              ok: true,
            })
          );
          break;
        }

        case 'server:exec': {
          const command = String(msg.command || '');
          const cwd = typeof msg.cwd === 'string' ? msg.cwd : undefined;
          const result = await executeRemoteCommand(command, cwd);
          ws.send(
            JSON.stringify({
              type: 'agent:exec_result',
              requestId: msg.requestId,
              targetAdminId: msg.targetAdminId,
              command,
              ...result,
            })
          );
          break;
        }

        case 'server:processes_list': {
          const processes = await listRunningProcesses();
          ws.send(
            JSON.stringify({
              type: 'agent:processes_result',
              requestId: msg.requestId,
              targetAdminId: msg.targetAdminId,
              processes,
            })
          );
          break;
        }

        case 'server:process_kill': {
          const pid = Number(msg.pid || 0);
          if (pid > 0) {
            try {
              if (process.platform === 'win32') {
                execFile('taskkill.exe', ['/F', '/PID', String(pid)], () => {});
              } else {
                process.kill(pid, 'SIGKILL');
              }
            } catch {
              // ignore
            }
          }
          setTimeout(async () => {
            const processes = await listRunningProcesses();
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'agent:processes_result',
                  requestId: msg.requestId,
                  targetAdminId: msg.targetAdminId,
                  processes,
                })
              );
            }
          }, 400);
          break;
        }

        case 'server:command': {
          const action = msg.action as BatchActionType;
          if (action === 'lock') {
            applyLockState(true, ws);
          } else if (action === 'unlock') {
            applyLockState(false, ws);
          } else if (action === 'broadcast_message') {
            const text = typeof msg.message === 'string' ? msg.message.trim() : '';
            if (text && process.platform === 'win32') {
              const b64Msg = Buffer.from(text, 'utf8').toString('base64');
              const psCmd = `Add-Type -AssemblyName System.Windows.Forms; $m=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64Msg}')); [System.Windows.Forms.MessageBox]::Show($m,'Aviso da TI — vDesk','OK','Information') | Out-Null`;
              execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], { windowsHide: true }, () => {});
            }
          } else if (action === 'request_thumbnails') {
            const thumb = await captureMonitorFrame(0, 'low');
            if (thumb && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'agent:thumbnail', dataUrl: thumb }));
            }
          } else if (action === 'restart_agent') {
            applyLockState(false);
            stopBorderOverlay();
            ws.close();
          } else if (action === 'reboot_os') {
            if (process.platform === 'win32') {
              exec('shutdown /r /t 5 /c "Reinicializacao solicitada via vDesk"');
            } else {
              execFile('systemctl', ['reboot'], () => {});
            }
          } else if (action === 'shutdown_os') {
            if (process.platform === 'win32') {
              exec('shutdown /s /t 5 /c "Desligamento solicitado via vDesk"');
            } else {
              execFile('systemctl', ['poweroff'], () => {});
            }
          }
          break;
        }

        default:
          break;
      }
    });

    ws.on('close', (code, reasonBuf) => {
      const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
      scheduleReconnect(`close code=${code}${reason ? ` reason=${reason}` : ''}`);
    });

    ws.on('error', (err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errCode = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
      const combined = `${errCode} ${errMsg}`;
      const isTlsIssue =
        /CERT_|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|DEPTH_ZERO_SELF_SIGNED|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH|certificate|tls|ssl/i.test(
          combined
        );
      if (isTlsIssue) {
        logAgent(
          'ERROR',
          `TLS/HTTPS certificate validation failed for ${serverUrl} (${errCode || 'TLS_ERROR'}): ${errMsg}. Verifique se o domínio, o certificado Let's Encrypt do Caddy e a data/hora do Windows estão corretos.`
        );
      } else {
        logAgent('WARN', `WebSocket error (${errCode || 'WS_ERROR'}): ${errMsg}`);
      }
    });
  };

  const cleanupAll = () => {
    closeDirectSession();
    try {
      directWss?.close();
    } catch {
      // ignore
    }
    directWss = null;
    try {
      instanceLockServer.close();
    } catch {
      // ignore
    }
    stopConsentPrompt();
    stopLockProcess();
    stopBorderOverlay();
    stopTrayHelper();
    winCaptureDaemon.dispose();
    winInputDaemon.dispose();
  };

  process.on('SIGINT', () => {
    cleanupAll();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanupAll();
    process.exit(0);
  });
  process.on('exit', () => {
    cleanupAll();
  });

  if (process.platform === 'win32') {
    try {
      getCaptureExePath();
      winInputDaemon.precompile();
    } catch {
      // ignore precompile error; daemons will retry dynamically
    }
  }
  startTrayHelper();
  connect();
}

void startSilentAgent();
