import dgram from 'dgram';
import os from 'os';

const BEACON_PORT = 41234;
const DISCOVER_MAGIC = 'VDESK_DISCOVER';

function getPrimaryLanIp(): string {
  const nets = os.networkInterfaces();
  for (const addrs of Object.values(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        return addr.address;
      }
    }
  }
  return '127.0.0.1';
}

let beaconSocket: dgram.Socket | null = null;

export function startLanBeacon(httpPort: number): void {
  if (beaconSocket) return;
  try {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    socket.on('message', (msg, rinfo) => {
      if (msg.toString('utf8').trim() !== DISCOVER_MAGIC) return;
      const response = JSON.stringify({
        service: 'vdesk-agent',
        wsUrl: `ws://${getPrimaryLanIp()}:${httpPort}/ws/agent`,
      });
      const buf = Buffer.from(response, 'utf8');
      socket.send(buf, 0, buf.length, rinfo.port, rinfo.address);
    });

    socket.on('error', () => {
      // Ignore if UDP port is restricted in containerized environments
    });

    socket.bind(BEACON_PORT, '0.0.0.0');
    beaconSocket = socket;
  } catch {
    // Non-fatal in sandboxed environments
  }
}

export function stopLanBeacon(): void {
  if (!beaconSocket) return;
  try {
    beaconSocket.close();
  } catch {
    // ignore
  }
  beaconSocket = null;
}

