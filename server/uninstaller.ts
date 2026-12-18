export function buildTotalUninstallerBat(): string {
  const psScript = `
$ErrorActionPreference = "Continue"

function Write-Step([string]$msg) {
  Write-Host ("  [+] " + $msg)
}

Write-Host ""
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host "   vDesk Acesso Remoto - Desinstalador Total         " -ForegroundColor Cyan
Write-Host "=====================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Parar e remover Tarefas Agendadas
Write-Step "Removendo tarefas agendadas do vDesk..."
$fixedTasks = @("vDeskEstacao", "vDeskServidor")
foreach ($tName in $fixedTasks) {
  try { Start-Process schtasks.exe -ArgumentList ('/End /TN "' + $tName + '"') -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null } catch {}
  try { Unregister-ScheduledTask -TaskName $tName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
  try { Start-Process schtasks.exe -ArgumentList ('/Delete /TN "' + $tName + '" /F') -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null } catch {}
}
try {
  Get-ScheduledTask -ErrorAction SilentlyContinue |
    Where-Object { $_.TaskName -like "*vDesk*" -or $_.TaskName -like "*Acessa*" } |
    ForEach-Object {
      try { Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue } catch {}
      try { Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
      try { Start-Process schtasks.exe -ArgumentList ('/Delete /TN "' + $_.TaskName + '" /F') -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null } catch {}
    }
} catch {}

# 2. Parar e remover Servicos Windows (caso existam)
Write-Step "Verificando servicos em segundo plano..."
try {
  Get-Service -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like "*vDesk*" -or $_.DisplayName -like "*vDesk*" } |
    ForEach-Object {
      try { Stop-Service -Name $_.Name -Force -ErrorAction SilentlyContinue } catch {}
      try { Start-Process sc.exe -ArgumentList ('delete "' + $_.Name + '"') -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null } catch {}
    }
} catch {}

# 3. Encerrar todos os processos do vDesk (preservando este desinstalador e processo pai)
Write-Step "Encerrando processos ativos do vDesk..."
$selfPid = $PID
$parentPid = 0
$killIds = New-Object System.Collections.Generic.List[int]

try {
  $procs = Get-CimInstance Win32_Process -ErrorAction Stop
} catch {
  $procs = Get-WmiObject Win32_Process -ErrorAction SilentlyContinue
}

if ($procs) {
  foreach ($p in $procs) {
    if ([int]$p.ProcessId -eq $selfPid) {
      $parentPid = [int]$p.ParentProcessId
      break
    }
  }

  foreach ($p in $procs) {
    $procId = [int]$p.ProcessId
    if ($procId -eq $selfPid -or $procId -eq $parentPid) { continue }
    $pName = [string]$p.Name
    $cmd = [string]$p.CommandLine
    if ($cmd -and ($cmd -like "*VDESK_UNINSTALLER_MARKER*" -or $cmd -like "*VDESK_UNINSTALL_START*" -or $cmd -like "*Desinstalador*")) { continue }

    $match = $false
    if ($pName -like "vdesk*" -or $pName -like "Uninstall-vDesk*" -or $pName -like "AcessaLe*") {
      $match = $true
    } elseif ($pName -ieq "node.exe" -and $cmd -and ($cmd -like "*vdesk*" -or $cmd -like "*agent.cjs*")) {
      $match = $true
    } elseif (($pName -ieq "wscript.exe" -or $pName -ieq "cscript.exe" -or $pName -ieq "powershell.exe" -or $pName -ieq "pwsh.exe") -and $cmd -and ($cmd -like "*\\vDesk\\*" -or $cmd -like "*vdesk-*")) {
      $match = $true
    }

    if ($match) {
      $killIds.Add($procId)
    }
  }
}

foreach ($kid in $killIds) {
  try { Stop-Process -Id $kid -Force -ErrorAction SilentlyContinue } catch {}
}

try {
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.Id -ne $selfPid -and $_.Id -ne $parentPid -and (
        $_.ProcessName -like "vdesk*" -or
        $_.ProcessName -like "Uninstall-vDesk*" -or
        $_.ProcessName -like "AcessaLe*"
      )
    } |
    ForEach-Object {
      try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
} catch {}

Start-Sleep -Milliseconds 500

# 4. Remover entradas de inicializacao automatica e Desinstaladores no Registro
Write-Step "Limpando registros de inicializacao e programas instalados..."
$runPaths = @(
  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
  "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
  "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Run"
)
foreach ($rp in $runPaths) {
  if (Test-Path $rp) {
    try {
      $item = Get-Item -Path $rp -ErrorAction SilentlyContinue
      if ($item) {
        foreach ($valName in $item.GetValueNames()) {
          if ($valName -like "*vDesk*" -or $valName -like "*Acessa*") {
            Remove-ItemProperty -Path $rp -Name $valName -ErrorAction SilentlyContinue
          }
        }
      }
    } catch {}
  }
}

$uninstallRoots = @(
  "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
)
foreach ($ur in $uninstallRoots) {
  if (Test-Path $ur) {
    try {
      Get-ChildItem -Path $ur -ErrorAction SilentlyContinue |
        Where-Object { $_.PSChildName -like "*vDesk*" -or $_.PSChildName -like "*Acessa*" } |
        ForEach-Object {
          Remove-Item -Path $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {}
  }
}

# 5. Remover atalhos da Area de Trabalho e Menu Iniciar
Write-Step "Removendo atalhos da Area de Trabalho e Menu Iniciar..."
$desktopDirs = @(
  [Environment]::GetFolderPath("DesktopDirectory"),
  [Environment]::GetFolderPath("CommonDesktopDirectory")
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

foreach ($dd in $desktopDirs) {
  Get-ChildItem -Path $dd -Filter "*vDesk*.lnk" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  Get-ChildItem -Path $dd -Filter "*Acessa*.lnk" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
}

$programDirs = @(
  [Environment]::GetFolderPath("Programs"),
  [Environment]::GetFolderPath("CommonPrograms")
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -Unique

foreach ($pd in $programDirs) {
  $vdeskMenu = Join-Path $pd "vDesk"
  if (Test-Path $vdeskMenu) {
    Remove-Item -Path $vdeskMenu -Recurse -Force -ErrorAction SilentlyContinue
  }
  Get-ChildItem -Path $pd -Filter "*vDesk*" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
  Get-ChildItem -Path $pd -Filter "*Acessa*" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}

# 6. Remover regras de Firewall (se instaladas no servidor Windows)
Write-Step "Removendo regras de firewall do vDesk (se houver)..."
try { & netsh.exe advfirewall firewall delete rule name="vDesk Server TCP" 2>&1 | Out-Null } catch {}
try { & netsh.exe advfirewall firewall delete rule name="vDesk LAN UDP" 2>&1 | Out-Null } catch {}

# 7. Remover pastas de instalacao, cache, IDs e executaveis compilados
Write-Step "Removendo pastas, cache e arquivos temporarios..."
$targetDirs = New-Object System.Collections.Generic.List[string]
if ($env:ProgramData) { $targetDirs.Add((Join-Path $env:ProgramData "vDesk")) }
if ($env:LocalAppData) { $targetDirs.Add((Join-Path $env:LocalAppData "vDesk")) }
if ($env:AppData) { $targetDirs.Add((Join-Path $env:AppData "vDesk")) }
if ($env:TEMP) { $targetDirs.Add((Join-Path $env:TEMP "vdesk-helpers")) }
if ((Test-Path "C:\\vDesk\\start-vdesk-server.bat") -and -not (Test-Path "C:\\vDesk\\.git")) {
  $targetDirs.Add("C:\\vDesk")
}

$usersRoot = Join-Path $env:SystemDrive "Users"
if (Test-Path $usersRoot) {
  Get-ChildItem -Path $usersRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    $uLocal = Join-Path $_.FullName "AppData\\Local\\vDesk"
    if (Test-Path $uLocal) { $targetDirs.Add($uLocal) }
    $uMenu = Join-Path $_.FullName "AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\vDesk"
    if (Test-Path $uMenu) { $targetDirs.Add($uMenu) }
    $uDesk = Join-Path $_.FullName "Desktop"
    if (Test-Path $uDesk) {
      Get-ChildItem -Path $uDesk -Filter "*vDesk*.lnk" -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    }
  }
}

$uniqueDirs = $targetDirs | Select-Object -Unique
foreach ($dir in $uniqueDirs) {
  if (-not (Test-Path $dir)) { continue }
  for ($attempt = 1; $attempt -le 5; $attempt++) {
    try {
      Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    } catch {}
    if (-not (Test-Path $dir)) { break }
    Start-Sleep -Milliseconds 400
  }
  if (Test-Path $dir) {
    Write-Host ("  [!] Nao foi possivel remover totalmente: " + $dir) -ForegroundColor Yellow
  } else {
    Write-Host ("      Removido: " + $dir) -ForegroundColor DarkGray
  }
}

Write-Host ""
Write-Host "Desinstalacao total do vDesk concluida! Maquina limpa para reinstalar/atualizar." -ForegroundColor Green
Write-Host ""
`.trim();

  const payloadB64 = Buffer.from(psScript, 'utf8').toString('base64');
  const wrappedLines = payloadB64.match(/.{1,120}/g) || [];

  const psBootstrap = `
$ErrorActionPreference = "Stop"
$raw = Get-Content -LiteralPath $env:VDESK_BAT_PATH -Raw
$m = [regex]::Match($raw, "::VDESK_UNINSTALL_START\\r?\\n([\\s\\S]*?)\\r?\\n::VDESK_UNINSTALL_END")
if (-not $m.Success) { throw "Bloco do desinstalador ausente no arquivo." }
$b64 = ($m.Groups[1].Value -replace "\\s+", "")
$code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
& ([scriptblock]::Create($code))
`.trim();

  const encodedBootstrap = Buffer.from(psBootstrap, 'utf16le').toString('base64');

  const batLines = [
    '@echo off',
    'chcp 65001 >nul',
    'title vDesk - Desinstalador Total',
    'setlocal',
    'set "VDESK_UNINSTALLER_MARKER=1"',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b 0',
    ')',
    'set "VDESK_BAT_PATH=%~f0"',
    'echo Iniciando desinstalacao total do vDesk...',
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedBootstrap}`,
    'if errorlevel 1 (',
    '  echo.',
    '  echo Ocorreu um aviso durante a remocao. Verifique as mensagens acima.',
    '  pause',
    '  exit /b 1',
    ')',
    'timeout /t 4 >nul',
    'exit /b 0',
    '::VDESK_UNINSTALL_START',
    ...wrappedLines,
    '::VDESK_UNINSTALL_END',
    '',
  ];

  return batLines.join('\r\n');
}
