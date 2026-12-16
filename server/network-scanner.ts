import { execFile } from 'child_process';
import dns from 'dns/promises';
import fs from 'fs';
import net from 'net';
import os from 'os';
import type {
  AgentCoverageStatus,
  MachineRecord,
  NetworkDeviceRecord,
  NetworkSubnetInfo,
} from '../shared/protocol.ts';
import {
  listDiscoveredDevices,
  type StoredNetworkDevice,
  upsertDiscoveredDevices,
} from './db.ts';

const WORKSTATION_PORTS = [445, 3389, 135, 22, 5900];

function ipToInt(ip: string): number {
  return ip.split('.').reduce((acc, oct) => ((acc << 8) | (Number(oct) & 255)) >>> 0, 0);
}

function intToIp(num: number): string {
  return [
    (num >>> 24) & 255,
    (num >>> 16) & 255,
    (num >>> 8) & 255,
    num & 255,
  ].join('.');
}

function isPrivateCorporateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  return false;
}

export function getLocalSubnets(): NetworkSubnetInfo[] {
  const nets = os.networkInterfaces();
  const result: NetworkSubnetInfo[] = [];

  for (const [ifaceName, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        const ipInt = ipToInt(addr.address);
        const maskInt = ipToInt(addr.netmask);
        const netInt = (ipInt & maskInt) >>> 0;
        const cidrBits = maskInt
          .toString(2)
          .split('')
          .filter((b) => b === '1').length;
        result.push({
          interfaceName: ifaceName,
          localIp: addr.address,
          netmask: addr.netmask,
          cidr: `${intToIp(netInt)}/${cidrBits}`,
        });
      }
    }
  }
  return result;
}

export function validateCorporateCidr(inputCidr: string): { baseIp: string; hosts: string[]; normalizedCidr: string } {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(inputCidr.trim());
  if (!match) {
    throw new Error('Formato de sub-rede inválido. Use o padrão CIDR (ex.: 192.168.1.0/24).');
  }
  const ip = match[1];
  const prefix = Number(match[2]);
  if (prefix < 22 || prefix > 30) {
    throw new Error('O prefixo da varredura deve estar entre /22 e /30.');
  }

  const localSubnets = getLocalSubnets();
  const isLocalSubnet = localSubnets.some((s) => s.cidr.startsWith(ip.split('.').slice(0, 3).join('.')));
  if (!isPrivateCorporateIpv4(ip) && !isLocalSubnet) {
    throw new Error('Somente sub-redes corporativas privadas (RFC1918) ou locais do servidor são permitidas.');
  }

  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  const network = (ipToInt(ip) & mask) >>> 0;
  const totalHosts = Math.min(510, Math.pow(2, 32 - prefix) - 2);
  const hosts: string[] = [];
  for (let i = 1; i <= totalHosts; i++) {
    hosts.push(intToIp((network + i) >>> 0));
  }

  return {
    baseIp: intToIp(network),
    hosts,
    normalizedCidr: `${intToIp(network)}/${prefix}`,
  };
}

async function readOsArpTable(): Promise<Map<string, { mac: string; iface: string }>> {
  const map = new Map<string, { mac: string; iface: string }>();

  if (process.platform === 'linux' && fs.existsSync('/proc/net/arp')) {
    try {
      const content = fs.readFileSync('/proc/net/arp', 'utf8');
      const lines = content.split('\n').slice(1);
      for (const line of lines) {
        const cols = line.trim().split(/\s+/);
        if (cols.length >= 6) {
          const ip = cols[0];
          const mac = cols[3];
          const iface = cols[5];
          if (ip && mac && mac !== '00:00:00:00:00:00') {
            map.set(ip, { mac: mac.toUpperCase(), iface });
          }
        }
      }
      return map;
    } catch {
      // Fallback below
    }
  }

  await new Promise<void>((resolve) => {
    execFile('arp', ['-a'], { timeout: 2500 }, (err, stdout) => {
      if (!err && stdout) {
        const lines = stdout.split('\n');
        for (const line of lines) {
          const m = /(\d{1,3}(?:\.\d{1,3}){3})[^\da-fA-F]*([0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2}[:-][0-9a-fA-F]{2})/.exec(
            line
          );
          if (m) {
            map.set(m[1], { mac: m[2].replace(/-/g, ':').toUpperCase(), iface: 'LAN' });
          }
        }
      }
      resolve();
    });
  });

  return map;
}

function probeTcpPort(ip: string, port: number, timeoutMs = 200): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (open: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, ip);
  });
}

async function resolveHostnameSafe(ip: string): Promise<string> {
  try {
    const names = await Promise.race([
      dns.reverse(ip),
      new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 350)),
    ]);
    return names[0] || '';
  } catch {
    return '';
  }
}

async function mapConcurrent<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let idx = 0;

  const runWorker = async () => {
    while (idx < items.length) {
      const currentIdx = idx++;
      results[currentIdx] = await worker(items[currentIdx]);
    }
  };

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

export async function runNetworkDiscoveryScan(requestedCidr?: string): Promise<{
  subnets: NetworkSubnetInfo[];
  discoveredCount: number;
  scannedCidr: string;
}> {
  const subnets = getLocalSubnets();
  let targetCidr = requestedCidr?.trim();

  if (!targetCidr) {
    if (subnets.length > 0) {
      const first = subnets[0];
      const octets = first.localIp.split('.');
      targetCidr = `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
    } else {
      targetCidr = '192.168.1.0/24';
    }
  }

  const parsed = validateCorporateCidr(targetCidr);
  const arpBefore = await readOsArpTable();
  const now = new Date().toISOString();

  // Probe common workstation ports in parallel across subnet
  const probed = await mapConcurrent(parsed.hosts, 48, async (ip) => {
    const portResults = await Promise.all(
      WORKSTATION_PORTS.map(async (port) => ((await probeTcpPort(ip, port, 180)) ? port : null))
    );
    const openPorts = portResults.filter((p): p is number => p !== null);
    const arpEntry = arpBefore.get(ip);

    if (openPorts.length === 0 && !arpEntry) {
      return null;
    }

    const hostname = await resolveHostnameSafe(ip);
    const device: StoredNetworkDevice = {
      ipAddress: ip,
      macAddress: arpEntry?.mac || '',
      hostname,
      subnet: parsed.normalizedCidr,
      openPorts,
      discoverySource: openPorts.length > 0 ? 'TCP + ARP' : 'Tabela ARP',
      reachability: openPorts.length > 0 ? 'online' : 'arp_cached',
      lastDiscoveredAt: now,
    };
    return device;
  });

  const arpAfter = await readOsArpTable();
  const foundMap = new Map<string, StoredNetworkDevice>();

  for (const item of probed) {
    if (item) {
      const freshArp = arpAfter.get(item.ipAddress);
      if (freshArp && !item.macAddress) {
        item.macAddress = freshArp.mac;
      }
      foundMap.set(item.ipAddress, item);
    }
  }

  // Include any ARP neighbors even if from another local subnet
  for (const [ip, arp] of arpAfter.entries()) {
    if (!foundMap.has(ip)) {
      const hostname = await resolveHostnameSafe(ip);
      foundMap.set(ip, {
        ipAddress: ip,
        macAddress: arp.mac,
        hostname,
        subnet: parsed.normalizedCidr,
        openPorts: [],
        discoverySource: `ARP (${arp.iface})`,
        reachability: 'arp_cached',
        lastDiscoveredAt: now,
      });
    }
  }

  // Always include local server host entry so IT knows its own node
  for (const s of subnets) {
    if (!foundMap.has(s.localIp)) {
      foundMap.set(s.localIp, {
        ipAddress: s.localIp,
        macAddress: 'LOCAL-SERVER',
        hostname: os.hostname(),
        subnet: s.cidr,
        openPorts: [3000],
        discoverySource: `Servidor (${s.interfaceName})`,
        reachability: 'online',
        lastDiscoveredAt: now,
      });
    }
  }

  const devicesToStore = Array.from(foundMap.values());
  upsertDiscoveredDevices(devicesToStore);

  return {
    subnets,
    discoveredCount: devicesToStore.length,
    scannedCidr: parsed.normalizedCidr,
  };
}

export async function getMergedNetworkDevices(machines: MachineRecord[]): Promise<{
  subnets: NetworkSubnetInfo[];
  devices: NetworkDeviceRecord[];
}> {
  const subnets = getLocalSubnets();
  let stored = listDiscoveredDevices();

  // If no scan has been persisted yet, perform a fast ARP + local interface read
  if (stored.length === 0) {
    const arp = await readOsArpTable();
    const now = new Date().toISOString();
    const initial: StoredNetworkDevice[] = [];
    for (const [ip, info] of arp.entries()) {
      initial.push({
        ipAddress: ip,
        macAddress: info.mac,
        hostname: await resolveHostnameSafe(ip),
        subnet: subnets[0]?.cidr || 'LAN',
        openPorts: [],
        discoverySource: `ARP (${info.iface})`,
        reachability: 'arp_cached',
        lastDiscoveredAt: now,
      });
    }
    for (const s of subnets) {
      if (!initial.some((d) => d.ipAddress === s.localIp)) {
        initial.push({
          ipAddress: s.localIp,
          macAddress: 'LOCAL-SERVER',
          hostname: os.hostname(),
          subnet: s.cidr,
          openPorts: [3000],
          discoverySource: `Servidor (${s.interfaceName})`,
          reachability: 'online',
          lastDiscoveredAt: now,
        });
      }
    }
    if (initial.length > 0) {
      upsertDiscoveredDevices(initial);
      stored = listDiscoveredDevices();
    }
  }

  const byIp = new Map<string, NetworkDeviceRecord>();

  const mapCoverage = (m: MachineRecord): AgentCoverageStatus => {
    if (m.status === 'in_session') return 'agent_in_session';
    if (m.status === 'online') return 'agent_online';
    return 'agent_offline';
  };

  for (const d of stored) {
    const matchedMachine = machines.find(
      (m) =>
        m.ipAddress === d.ipAddress ||
        (d.hostname && m.hostname.toLowerCase() === d.hostname.toLowerCase())
    );
    byIp.set(d.ipAddress, {
      ipAddress: d.ipAddress,
      macAddress: d.macAddress,
      hostname: matchedMachine?.hostname || d.hostname || 'Estação sem DNS',
      subnet: d.subnet,
      openPorts: d.openPorts,
      discoverySource: d.discoverySource,
      reachability: matchedMachine && matchedMachine.status !== 'offline' ? 'online' : d.reachability,
      agentStatus: matchedMachine ? mapCoverage(matchedMachine) : 'no_agent',
      machineId: matchedMachine?.id || null,
      accessCode: matchedMachine?.accessCode || null,
      windowsUser: matchedMachine?.windowsUser || null,
      lastDiscoveredAt: d.lastDiscoveredAt,
    });
  }

  // Ensure every registered/connected vDesk machine is also visible in the company network view
  for (const m of machines) {
    const existing = byIp.get(m.ipAddress);
    if (!existing) {
      byIp.set(m.ipAddress, {
        ipAddress: m.ipAddress,
        macAddress: 'Agente vDesk',
        hostname: m.hostname,
        subnet: m.groupName,
        openPorts: [],
        discoverySource: 'Agente Conectado',
        reachability: m.status !== 'offline' ? 'online' : 'arp_cached',
        agentStatus: mapCoverage(m),
        machineId: m.id,
        accessCode: m.accessCode || null,
        windowsUser: m.windowsUser || null,
        lastDiscoveredAt: m.lastSeenAt,
      });
    }
  }

  const devices = Array.from(byIp.values()).sort((a, b) => {
    const rank = (s: AgentCoverageStatus) =>
      s === 'agent_in_session' ? 0 : s === 'agent_online' ? 1 : s === 'agent_offline' ? 2 : 3;
    const diff = rank(a.agentStatus) - rank(b.agentStatus);
    if (diff !== 0) return diff;
    return a.ipAddress.localeCompare(b.ipAddress, undefined, { numeric: true });
  });

  return { subnets, devices };
}
