import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';
import { getFailoverConfig } from './failover.ts';

let cachedBundle: string | null = null;

export async function getCompiledAgentBundle(): Promise<string> {
  if (cachedBundle) return cachedBundle;

  const entryPoint = path.resolve(process.cwd(), 'agent', 'vdesk-agent.ts');
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    minify: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    write: false,
    external: ['bufferutil', 'utf-8-validate'],
  });

  const output = result.outputFiles?.[0]?.text;
  if (!output) {
    throw new Error('Falha ao compilar bundle do agente vDesk.');
  }
  cachedBundle = output;
  return output;
}

export function buildSelfContainedBatInstaller(params: {
  wsUrl: string;
  groupName: string;
  agentBundleJs: string;
  enrollmentKey?: string;
}): string {
  const winDir = path.resolve(process.cwd(), 'agent', 'windows');
  const readWin = (file: string) => {
    const p = path.join(winDir, file);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  };

  const agentConfig: Record<string, unknown> = {
    serverUrl: params.wsUrl,
    groupName: params.groupName,
    thumbnailIntervalMs: 10000,
  };
  if (params.enrollmentKey) {
    agentConfig.enrollmentKey = params.enrollmentKey;
  }
  const failoverCfg = getFailoverConfig();
  if (failoverCfg.backupServerUrls.length > 0) {
    agentConfig.backupServerUrls = failoverCfg.backupServerUrls;
    agentConfig.failoverDelayMs = failoverCfg.failoverDelayMs;
    agentConfig.primaryDwellMs = failoverCfg.primaryDwellMs;
  }

  const payload = {
    'vdesk.agent.config.json': JSON.stringify(agentConfig, null, 2),
    'vdesk-agent.cjs': params.agentBundleJs,
    'windows/screen-capture.ps1': readWin('screen-capture.ps1'),
    'windows/input-bridge.ps1': readWin('input-bridge.ps1'),
    'windows/lock-screen.ps1': readWin('lock-screen.ps1'),
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const wrappedLines = payloadB64.match(/.{1,120}/g) || [];

  const psExtractScript = `
$ErrorActionPreference = "Stop"
$dir = Join-Path $env:ProgramData "vDesk\\Estacao"
New-Item -ItemType Directory -Force -Path (Join-Path $dir "windows") | Out-Null

$ErrorActionPreference = "Continue"
try {
  Start-Process schtasks.exe -ArgumentList '/End /TN "vDeskEstacao"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
  Unregister-ScheduledTask -TaskName "vDeskEstacao" -Confirm:$false -ErrorAction SilentlyContinue
  Start-Process schtasks.exe -ArgumentList '/Delete /TN "vDeskEstacao" /F' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like "vdesk-*" } | Stop-Process -Force -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*vdesk-agent.cjs*" -or $_.CommandLine -like "*agent.cjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like "*Acessa*" } | ForEach-Object {
    Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
} catch {}
$ErrorActionPreference = "Stop"

$raw = Get-Content -LiteralPath $env:VDESK_BAT_PATH -Raw
$m = [regex]::Match($raw, "::VDESK_PAYLOAD_START\\r?\\n([\\s\\S]*?)\\r?\\n::VDESK_PAYLOAD_END")
if (-not $m.Success) { throw "Payload ausente no instalador." }

$b64 = ($m.Groups[1].Value -replace "\\s+", "")
$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
$files = $json | ConvertFrom-Json
foreach ($prop in $files.PSObject.Properties) {
  $dest = Join-Path $dir ($prop.Name -replace "/", "\\")
  New-Item -ItemType Directory -Force -Path (Split-Path $dest -Parent) | Out-Null
  [IO.File]::WriteAllText($dest, [string]$prop.Value, (New-Object System.Text.UTF8Encoding($false)))
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd -and -not (Test-Path "C:\\Program Files\\nodejs\\node.exe")) {
  if (Get-Command winget.exe -ErrorAction SilentlyContinue) {
    try { winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements | Out-Null } catch {}
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  }
  if (-not $nodeCmd -and -not (Test-Path "C:\\Program Files\\nodejs\\node.exe")) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $arch = if ([Environment]::Is64BitOperatingSystem) { "x64" } else { "x86" }
    $msiUrl = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-$arch.msi"
    $msiPath = Join-Path $env:TEMP "nodejs-v22-lts.msi"
    Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing
    Start-Process msiexec.exe -ArgumentList ('/i "' + $msiPath + '" /qn /norestart') -Wait | Out-Null
    Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  }
}
if ($nodeCmd) {
  $nodeExe = $nodeCmd.Source
} elseif (Test-Path "C:\\Program Files\\nodejs\\node.exe") {
  $nodeExe = "C:\\Program Files\\nodejs\\node.exe"
} else {
  throw "Node.js LTS nao encontrado. Instale nodejs.org e execute novamente."
}

$q = [char]34
$agentCjs = Join-Path $dir "vdesk-agent.cjs"
$vbs = "Set sh = CreateObject(" + $q + "WScript.Shell" + $q + ")" + [Environment]::NewLine +
       "sh.CurrentDirectory = " + $q + $dir + $q + [Environment]::NewLine +
       "sh.Run " + $q + $q + $q + $nodeExe + $q + $q + " " + $q + $q + $agentCjs + $q + $q + $q + ", 0, False"
$vbsPath = Join-Path $dir "run-silent.vbs"
[IO.File]::WriteAllText($vbsPath, $vbs, [Text.Encoding]::Default)

$ErrorActionPreference = "Continue"
$trCmd = 'wscript.exe "' + $vbsPath + '"'
$trEsc = $trCmd.Replace('"', '\"')
$taskOk = $false
$p1 = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskEstacao" /TR "' + $trEsc + '" /SC ONLOGON /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
if ($p1.ExitCode -eq 0) {
  $taskOk = $true
} else {
  $p2 = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskEstacao" /TR "' + $trEsc + '" /SC ONLOGON /F') -Wait -PassThru -WindowStyle Hidden
  if ($p2.ExitCode -eq 0) { $taskOk = $true }
}
if ($taskOk) {
  try {
    $stSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden -ErrorAction Stop
    Set-ScheduledTask -TaskName "vDeskEstacao" -Settings $stSet -ErrorAction Stop | Out-Null
  } catch {}
}
try {
  Remove-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "vDeskEstacao" -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "vDeskEstacao" -ErrorAction SilentlyContinue
  if (-not $taskOk) {
    New-Item -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "vDeskEstacao" -Value $trCmd
  }
} catch {}
$running = $null
if ($taskOk) {
  Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskEstacao"' -Wait -WindowStyle Hidden | Out-Null
  for ($w = 0; $w -lt 8; $w++) {
    Start-Sleep -Milliseconds 350
    $running = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like "*vdesk-agent.cjs*" }
    if ($running) { break }
  }
}
if (-not $running) {
  Start-Process wscript.exe -ArgumentList ($q + $vbsPath + $q) -WorkingDirectory $dir
}
try {
  Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue |
    Where-Object { $_.Program -like "*\\node.exe" } |
    Get-NetFirewallRule -ErrorAction SilentlyContinue |
    Where-Object { $_.Direction -eq "Inbound" -and $_.Action -eq "Block" } |
    Remove-NetFirewallRule -ErrorAction SilentlyContinue
  Start-Process netsh.exe -ArgumentList 'advfirewall firewall delete rule name="vDesk LAN Direct"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
  Start-Process netsh.exe -ArgumentList 'advfirewall firewall add rule name="vDesk LAN Direct" dir=in action=allow protocol=TCP localport=19876 profile=any' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
} catch {}
try {
  $wsShell = New-Object -ComObject WScript.Shell
  $progDir = Join-Path ([Environment]::GetFolderPath("Programs")) "vDesk"
  New-Item -ItemType Directory -Force -Path $progDir | Out-Null
  $idExe = Join-Path $dir "vdesk-meu-id.exe"
  $sc = $wsShell.CreateShortcut((Join-Path $progDir "vDesk - Meu ID.lnk"))
  $sc.TargetPath = $idExe
  $sc.Arguments = "--show"
  $sc.WorkingDirectory = $dir
  $sc.Description = "Ver Meu ID de Acesso vDesk"
  $sc.Save()
} catch {}
$idFile = Join-Path $dir "data\\.agent-access-code"
for ($k = 0; $k -lt 8; $k++) {
  if (Test-Path $idFile) { break }
  Start-Sleep -Milliseconds 350
}
if (Test-Path $idFile) {
  $rawCode = (Get-Content -LiteralPath $idFile -Raw).Trim() -replace "\\D+", ""
  if ($rawCode.Length -eq 9) {
    $fmtCode = $rawCode.Substring(0,3) + " " + $rawCode.Substring(3,3) + " " + $rawCode.Substring(6,3)
    Write-Host ("SEU ID DE ACESSO VDESK: " + $fmtCode)
  }
}
`.trim();

  const encodedPs = Buffer.from(psExtractScript, 'utf16le').toString('base64');

  const batLines = [
    '@echo off',
    'chcp 65001 >nul',
    'title vDesk Estacao',
    'setlocal',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b 0',
    ')',
    'set "VDESK_BAT_PATH=%~f0"',
    'echo Instalando vDesk Estacao...',
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedPs}`,
    'if errorlevel 1 (',
    '  echo.',
    '  echo Falha na instalacao do vDesk Estacao.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo.',
    `echo vDesk Estacao ativo e conectado em ${params.wsUrl}`,
    'timeout /t 3 >nul',
    'exit /b 0',
    '::VDESK_PAYLOAD_START',
    ...wrappedLines,
    '::VDESK_PAYLOAD_END',
    '',
  ];

  return batLines.join('\r\n');
}
