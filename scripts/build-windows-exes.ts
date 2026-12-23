import fs from 'fs';
import os from 'os';
import path from 'path';
import { getCompiledAgentBundle } from '../server/agent-bundle.ts';
import { compileWindowsExeOnServer } from '../server/windows-exe-kit.ts';

function detectLanIp(): string {
  const ifaces = os.networkInterfaces();
  const candidates: string[] = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const lower = name.toLowerCase();
    if (lower.includes('loopback') || lower.includes('virtual') || lower.includes('vethernet')) {
      continue;
    }
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        candidates.push(addr.address);
      }
    }
  }

  const privateIp = candidates.find(
    (ip) =>
      ip.startsWith('192.168.') ||
      ip.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  );
  return privateIp || candidates[0] || 'localhost';
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('Este gerador precisa ser executado no Windows (usa o compilador .NET nativo).');
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const ipArg = args.find((a) => a.startsWith('--ip='));
  const portArg = args.find((a) => a.startsWith('--port='));
  const groupArg = args.find((a) => a.startsWith('--group='));

  const serverIp = (ipArg ? ipArg.slice(5) : process.env.VDESK_SERVER_IP || '').trim() || detectLanIp();
  const port = Number((portArg ? portArg.slice(7) : process.env.PORT || '3000').trim()) || 3000;
  const groupName = (groupArg ? groupArg.slice(8) : '').trim() || 'Matriz — Administrativo';

  const appUrlEnv = String(process.env.APP_URL || '').trim();
  let panelUrl = '';
  let wsUrl = '';
  if (appUrlEnv && appUrlEnv !== 'MY_APP_URL') {
    const parsed = new URL(appUrlEnv);
    if (parsed.protocol === 'https:') {
      panelUrl = parsed.origin;
      wsUrl = `wss://${parsed.host}/ws/agent`;
    }
  }
  if (!panelUrl || !wsUrl) {
    wsUrl = `ws://${serverIp}:${port}/ws/agent`;
    panelUrl = `http://${serverIp}:${port}`;
  }
  const enrollmentKey = String(process.env.AGENT_ENROLLMENT_KEY || '').trim() || undefined;

  const outDir = path.resolve(process.cwd(), 'Executaveis');
  fs.mkdirSync(outDir, { recursive: true });

  console.log(`[vDesk] Compilando executáveis para o servidor ${panelUrl}...`);
  const agentBundleJs = await getCompiledAgentBundle();

  const stationExe = await compileWindowsExeOnServer({
    kind: 'station',
    wsUrl,
    groupName,
    agentBundleJs,
    enrollmentKey,
  });
  fs.writeFileSync(path.join(outDir, 'vDesk-Estacao.exe'), stationExe);
  console.log('  OK -> Executaveis\\vDesk-Estacao.exe (Computadores / Usuários)');

  const panelExe = await compileWindowsExeOnServer({
    kind: 'panel',
    panelUrl,
  });
  fs.writeFileSync(path.join(outDir, 'vDesk-App.exe'), panelExe);
  console.log('  OK -> Executaveis\\vDesk-App.exe (App Desktop Portatil)');

  const panelInstallerExe = await compileWindowsExeOnServer({
    kind: 'panel-installer',
    panelUrl,
  });
  fs.writeFileSync(path.join(outDir, 'Instalar-vDesk-App.exe'), panelInstallerExe);
  console.log('  OK -> Executaveis\\Instalar-vDesk-App.exe (Instalador Completo App)');

  const serverExe = await compileWindowsExeOnServer({
    kind: 'server',
    defaultPort: port,
  });
  fs.writeFileSync(path.join(outDir, 'vDesk-Servidor.exe'), serverExe);
  console.log('  OK -> Executaveis\\vDesk-Servidor.exe (Configurador do Servidor)');
}

main().catch((err) => {
  console.error('[vDesk] Falha ao compilar executáveis:', err instanceof Error ? err.message : err);
  process.exit(1);
});
