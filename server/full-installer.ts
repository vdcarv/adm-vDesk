import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const ALLOWED_ROOT_FILES = new Set([
  '.env.example',
  '.gitignore',
  'Configurar-Servidor-vDesk.bat',
  'Gerar-Executaveis-Computadores.bat',
  'README.md',
  'bun.lock',
  'index.html',
  'metadata.json',
  'package.json',
  'server.ts',
  'tsconfig.json',
  'vite.config.ts',
]);

const ALLOWED_TOP_DIRS = new Set([
  'agent',
  'assets',
  'desktop',
  'scripts',
  'server',
  'shared',
  'src',
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntryInput {
  relPath: string;
  data: Buffer;
  mtime: Date;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const mins = date.getMinutes();
  const secs = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((mins & 0x3f) << 5) | (secs & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function buildZipBuffer(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.relPath.replace(/\\/g, '/'), 'utf8');
    const uncompressed = entry.data;
    const compressed = zlib.deflateRawSync(uncompressed, { level: 9 });
    const crc = crc32(uncompressed);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime);

    // Local File Header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed: 2.0
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // compression: deflate
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function collectProjectEntries(rootDir: string): ZipEntryInput[] {
  const resolvedRoot = path.resolve(rootDir);
  const entries: ZipEntryInput[] = [];

  const pushFileIfSafe = (absPath: string, relPath: string) => {
    const resolved = path.resolve(absPath);
    if (!resolved.startsWith(resolvedRoot + path.sep)) return;
    const base = path.basename(resolved).toLowerCase();
    if (
      base === '.env' ||
      (base.startsWith('.env.') && base !== '.env.example') ||
      base === '.session-secret' ||
      base.endsWith('.db') ||
      base.endsWith('.db-wal') ||
      base.endsWith('.db-shm') ||
      base.endsWith('.sqlite') ||
      base.endsWith('.sqlite-wal') ||
      base.endsWith('.sqlite-shm') ||
      base.endsWith('.sqlite3') ||
      base.endsWith('.pem') ||
      base.endsWith('.key') ||
      base.endsWith('.crt') ||
      base.endsWith('.log')
    ) {
      return;
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return;
    entries.push({
      relPath: relPath.replace(/\\/g, '/'),
      data: fs.readFileSync(resolved),
      mtime: stat.mtime,
    });
  };

  const walkDir = (absDir: string, relDir: string) => {
    const resolved = path.resolve(absDir);
    if (!resolved.startsWith(resolvedRoot + path.sep)) return;
    const items = fs.readdirSync(resolved, { withFileTypes: true });
    for (const item of items) {
      if (
        item.name === 'node_modules' ||
        item.name === '.git' ||
        item.name === '.aistudio' ||
        item.name === 'dist' ||
        item.name === 'Executaveis' ||
        item.name === 'data'
      ) {
        continue;
      }
      const childAbs = path.join(resolved, item.name);
      const childRel = `${relDir}/${item.name}`;
      if (item.isDirectory()) {
        walkDir(childAbs, childRel);
      } else if (item.isFile()) {
        pushFileIfSafe(childAbs, childRel);
      }
    }
  };

  for (const rootFile of ALLOWED_ROOT_FILES) {
    const abs = path.join(resolvedRoot, rootFile);
    if (fs.existsSync(abs)) {
      pushFileIfSafe(abs, rootFile);
    }
  }

  for (const topDir of ALLOWED_TOP_DIRS) {
    const abs = path.join(resolvedRoot, topDir);
    if (fs.existsSync(abs)) {
      walkDir(abs, topDir);
    }
  }

  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return entries;
}

export function buildProjectZipBuffer(rootDir = process.cwd()): Buffer {
  const entries = collectProjectEntries(rootDir);
  return buildZipBuffer(entries);
}

export function buildAllInOneWindowsInstallerBat(opts: {
  panelUrl: string;
  wsUrl: string;
  groupName: string;
  defaultPort?: number;
  rootDir?: string;
}): string {
  const defaultPort = opts.defaultPort || 3000;
  const zipBuf = buildProjectZipBuffer(opts.rootDir || process.cwd());
  const zipB64 = zipBuf.toString('base64');
  const wrappedB64 = zipB64.replace(/.{1,120}/g, '$&\r\n').trim();

  const psScript = `
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Write-Host "==========================================================" -ForegroundColor Green
Write-Host "  vDesk Acesso Remoto — Instalador Completo (Tudo em 1)   " -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
Write-Host ""
Write-Host "Este instalador extrai automaticamente todo o sistema (sem"
Write-Host "precisar descompactar ZIP), instala dependencias e gera os"
Write-Host "executaveis nativos (.EXE) prontos para uso."
Write-Host ""

$selfBat = $env:VDESK_SELF_BAT
if ([string]::IsNullOrWhiteSpace($selfBat) -or -not (Test-Path -LiteralPath $selfBat)) {
  throw "Caminho do instalador nao encontrado."
}

$defaultDir = "C:\\vDesk"
$targetInput = Read-Host "Pasta de instalacao (Enter = $defaultDir)"
$installDir = if ([string]::IsNullOrWhiteSpace($targetInput)) { $defaultDir } else { $targetInput.Trim().Trim('"') }

Write-Host ""
Write-Host "Escolha o modo de instalacao:" -ForegroundColor Cyan
Write-Host "  [1] Instalacao Completa (Servidor + App TI + Gerar todos os .EXE) [Padrao]"
Write-Host "  [2] Apenas Extrair Projeto + Compilar Todos os .EXE na pasta"
$modeInput = Read-Host "Opcao (Enter = 1)"
$mode = if ([string]::IsNullOrWhiteSpace($modeInput)) { "1" } else { $modeInput.Trim() }

$port = "${defaultPort}"
if ($mode -eq "1") {
  $portInput = Read-Host "Porta do servidor (Enter = ${defaultPort})"
  if (-not [string]::IsNullOrWhiteSpace($portInput)) { $port = $portInput.Trim() }
}

Write-Host ""
Write-Host "[1/5] Extraindo pacote completo para $installDir ..." -ForegroundColor Yellow
New-Item -ItemType Directory -Force -Path $installDir | Out-Null

$rawText = [IO.File]::ReadAllText($selfBat, [Text.Encoding]::ASCII)
$mStart = "::VDESK_ZIP_BEGIN"
$mEnd = "::VDESK_ZIP_END"
$iStart = $rawText.IndexOf($mStart)
$iEnd = $rawText.IndexOf($mEnd)
if ($iStart -lt 0 -or $iEnd -le $iStart) {
  throw "Pacote interno corrompido ou incompleto."
}
$b64Block = $rawText.Substring($iStart + $mStart.Length, $iEnd - ($iStart + $mStart.Length)) -replace "\\s+", ""
$zipBytes = [Convert]::FromBase64String($b64Block)
$tmpZip = Join-Path $env:TEMP ("vdesk-pkg-" + [Guid]::NewGuid().ToString("N") + ".zip")
[IO.File]::WriteAllBytes($tmpZip, $zipBytes)
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
  if ([Type]::GetType("System.IO.Compression.ZipFile, System.IO.Compression.FileSystem")) {
    $archive = [System.IO.Compression.ZipFile]::OpenRead($tmpZip)
    try {
      foreach ($entry in $archive.Entries) {
        if ([string]::IsNullOrEmpty($entry.Name)) { continue }
        $destPath = [IO.Path]::GetFullPath((Join-Path $installDir $entry.FullName))
        $rootFull = [IO.Path]::GetFullPath($installDir).TrimEnd('\\') + '\\'
        if (-not $destPath.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) { continue }
        $destDir = [IO.Path]::GetDirectoryName($destPath)
        if (-not (Test-Path -LiteralPath $destDir)) {
          New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)
      }
    } finally {
      $archive.Dispose()
    }
  } else {
    Expand-Archive -LiteralPath $tmpZip -DestinationPath $installDir -Force
  }
} finally {
  Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
}

function Find-Node22 {
  $cands = @()
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  if (Test-Path "C:\\Program Files\\nodejs\\node.exe") { $cands += "C:\\Program Files\\nodejs\\node.exe" }
  foreach ($p in $cands) {
    try {
      $v = (& $p -v).Trim()
      if ($v -match '^v(\\d+)\\.' -and [int]$Matches[1] -ge 20) { return $p }
    } catch {}
  }
  return $null
}

Write-Host "[2/5] Verificando Node.js 22 LTS ..." -ForegroundColor Yellow
$nodeExe = Find-Node22
if (-not $nodeExe) {
  Write-Host "      Instalando Node.js 22 LTS automaticamente..."
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    try { winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements | Out-Null } catch {}
    $nodeExe = Find-Node22
  }
  if (-not $nodeExe) {
    $arch = if ([Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
    $msiUrl = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-$arch.msi"
    $msiPath = Join-Path $env:TEMP "nodejs-v22-lts.msi"
    Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing
    $p = Start-Process msiexec.exe -ArgumentList ('/i "' + $msiPath + '" /qn /norestart') -Wait -PassThru
    Remove-Item -LiteralPath $msiPath -Force -ErrorAction SilentlyContinue
    if ($p.ExitCode -ne 0) { throw ("Falha ao instalar Node.js MSI (codigo " + $p.ExitCode + ").") }
    $nodeExe = Find-Node22
  }
}
if (-not $nodeExe) {
  throw "Node.js 20+ nao encontrado. Instale em https://nodejs.org e execute novamente."
}

$npmExe = Join-Path (Split-Path $nodeExe -Parent) "npm.cmd"
if (-not (Test-Path -LiteralPath $npmExe)) {
  $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($npmCmd) { $npmExe = $npmCmd.Source }
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$envPath = Join-Path $installDir ".env"
if (-not (Test-Path -LiteralPath $envPath)) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = ([BitConverter]::ToString($bytes) -replace "-", "").ToLower()
  [IO.File]::WriteAllLines($envPath, @("PORT=$port", "VDESK_TOKEN_SECRET=$secret"), $utf8NoBom)
}

Write-Host "[3/5] Instalando dependencias e compilando interface ..." -ForegroundColor Yellow
Push-Location -LiteralPath $installDir
try {
  $ErrorActionPreference = "Continue"
  & $npmExe install --legacy-peer-deps
  if ($LASTEXITCODE -ne 0) { throw "Falha ao executar npm install." }
  & $npmExe run build
  if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar interface Web (npm run build)." }

  Write-Host "[4/5] Compilando executaveis nativos (.EXE) ..." -ForegroundColor Yellow
  $tsxCli = Join-Path $installDir "node_modules\\tsx\\dist\\cli.mjs"
  $env:PORT = $port
  & $nodeExe $tsxCli (Join-Path $installDir "scripts\\build-windows-exes.ts")
  if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar executaveis .EXE." }
  $ErrorActionPreference = "Stop"
} finally {
  Pop-Location
}

$exeOutDir = Join-Path $installDir "Executaveis"

if ($mode -eq "1") {
  Write-Host "[5/5] Configurando servidor em segundo plano e Firewall ..." -ForegroundColor Yellow
  $ErrorActionPreference = "Continue"
  & netsh.exe advfirewall firewall delete rule name="vDesk Server TCP" 2>&1 | Out-Null
  & netsh.exe advfirewall firewall delete rule name="vDesk LAN UDP" 2>&1 | Out-Null
  & netsh.exe advfirewall firewall add rule name="vDesk Server TCP" dir=in action=allow protocol=TCP localport=$port 2>&1 | Out-Null
  & netsh.exe advfirewall firewall add rule name="vDesk LAN UDP" dir=in action=allow protocol=UDP localport=41234 2>&1 | Out-Null

  $q = [char]34
  $tsxCli = Join-Path $installDir "node_modules\\tsx\\dist\\cli.mjs"
  $batLines = @(
    "@echo off",
    "chcp 65001 >nul",
    ("cd /d " + $q + $installDir + $q),
    "set NODE_ENV=production",
    ($q + $nodeExe + $q + " " + $q + $tsxCli + $q + " server.ts")
  )
  $cmdRunner = Join-Path $installDir "start-vdesk-server.bat"
  [IO.File]::WriteAllLines($cmdRunner, $batLines, $utf8NoBom)

  $progDir = Join-Path $env:ProgramData "vDesk\\Servidor"
  New-Item -ItemType Directory -Force -Path $progDir | Out-Null
  $vbsClean = Join-Path $progDir "start-hidden.vbs"
  $vbs = "CreateObject(" + $q + "WScript.Shell" + $q + ").Run " + $q + $q + $q + $cmdRunner + $q + $q + $q + ", 0, False"
  [IO.File]::WriteAllText($vbsClean, $vbs, [Text.Encoding]::Default)

  try {
    $procs = Get-WmiObject Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
    foreach ($pr in $procs) {
      if ($pr.CommandLine -and $pr.CommandLine -like "*server.ts*") { $pr.Terminate() | Out-Null }
    }
  } catch {}

  $trCmd = 'wscript.exe "' + $vbsClean + '"'
  $trEsc = $trCmd.Replace('"', '\\"')
  Start-Process schtasks.exe -ArgumentList '/End /TN "vDeskServidor"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
  $pCreate = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskServidor" /TR "' + $trEsc + '" /SC ONSTART /RU SYSTEM /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
  if ($pCreate.ExitCode -eq 0) {
    Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskServidor"' -Wait -WindowStyle Hidden | Out-Null
  } else {
    Start-Process wscript.exe -ArgumentList ($q + $vbsClean + $q)
  }

  $nativeApp = Join-Path $exeOutDir "vDesk-App.exe"
  if (Test-Path -LiteralPath $nativeApp) {
    Start-Process $nativeApp -ArgumentList "--install-shortcut"
  }
}

Write-Host ""
Write-Host "Instalacao concluida com sucesso em $installDir!" -ForegroundColor Green
Write-Host "Executaveis prontos em $exeOutDir" -ForegroundColor Cyan
Start-Process explorer.exe $exeOutDir
`.trim();

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return [
    '@echo off',
    'chcp 65001 >nul',
    'title vDesk Acesso Remoto — Instalador Completo (Tudo em 1)',
    'setlocal',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b 0',
    ')',
    'set "VDESK_SELF_BAT=%~f0"',
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
    'echo.',
    'pause',
    'exit /b 0',
    '',
    '::VDESK_ZIP_BEGIN',
    wrappedB64,
    '::VDESK_ZIP_END',
    '',
  ].join('\r\n');
}
