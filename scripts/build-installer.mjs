import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';

const rootDir = process.cwd();
const outDir = path.resolve(rootDir, 'dist-installer');
const agentOutDir = path.join(outDir, 'agent');
const winOutDir = path.join(agentOutDir, 'windows');
const brandingOutDir = path.join(outDir, 'branding');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(winOutDir, { recursive: true });
fs.mkdirSync(brandingOutDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'agent', 'vdesk-agent.ts')],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  outfile: path.join(agentOutDir, 'vdesk-agent.cjs'),
  external: ['bufferutil', 'utf-8-validate'],
});

// Copy Windows scripts and config template
for (const file of ['screen-capture.ps1', 'input-bridge.ps1', 'lock-screen.ps1', 'install-service.ps1']) {
  fs.copyFileSync(
    path.resolve(rootDir, 'agent', 'windows', file),
    path.join(winOutDir, file)
  );
}

fs.copyFileSync(
  path.resolve(rootDir, 'agent', 'vdesk.agent.config.example.json'),
  path.join(agentOutDir, 'vdesk.agent.config.example.json')
);

// Copy vDesk branding SVGs
for (const file of ['vdesk-icon.svg', 'vdesk-horizontal.svg']) {
  fs.copyFileSync(
    path.resolve(rootDir, 'assets', 'branding', file),
    path.join(brandingOutDir, file)
  );
}

// Generate minimal standalone package.json for agent runtime
const rootPkg = JSON.parse(fs.readFileSync(path.resolve(rootDir, 'package.json'), 'utf8'));
fs.writeFileSync(
  path.join(agentOutDir, 'package.json'),
  JSON.stringify(
    {
      name: 'vdesk-agent',
      version: '1.0.0',
      private: true,
      type: 'commonjs',
      scripts: {
        start: 'node vdesk-agent.cjs',
      },
      dependencies: {
        ws: rootPkg.dependencies.ws,
      },
    },
    null,
    2
  )
);

console.log('[vDesk Build] Pacote do Agente silencioso gerado em:', agentOutDir);
console.log('[vDesk Build] Próximo passo no Windows: compile scripts/vdesk-agent-installer.iss com Inno Setup.');
