$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
$dir = (Get-Location).ProviderPath.TrimEnd('\')
$port = '3000'

function Test-NodeSqlite {
  param([string]$ExePath)
  if (-not (Test-Path -LiteralPath $ExePath)) { return $null }
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $v = (& $ExePath -v 2>$null)
    if (-not $v) { return $null }
    $vStr = ($v | Select-Object -First 1).ToString().Trim()
    if (-not ($vStr -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22)) { return $null }
    & $ExePath -e "require('node:sqlite')" 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { return '' }
    & $ExePath --experimental-sqlite -e "require('node:sqlite')" 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { return '--experimental-sqlite' }
  } catch {}
  finally {
    $ErrorActionPreference = $prevPref
  }
  return $null
}

function Find-Node {
  $cands = @()
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  if (Test-Path 'C:\Program Files\nodejs\node.exe') { $cands += 'C:\Program Files\nodejs\node.exe' }
  foreach ($p in ($cands | Select-Object -Unique)) {
    $flag = Test-NodeSqlite -ExePath $p
    if ($null -ne $flag) {
      return @{ Path = $p; SqliteFlag = $flag }
    }
  }
  return $null
}

$nodeInfo = Find-Node
if (-not $nodeInfo) {
  Write-Host 'Node.js 22+ com suporte a SQLite nao encontrado. Instalando Node.js 22.14.0 LTS automaticamente...' -ForegroundColor Yellow
  $arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
  $msiUrl = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-$arch.msi"
  $msiPath = Join-Path $env:TEMP 'nodejs-v22-lts.msi'
  Write-Host "Baixando $msiUrl..."
  Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing
  Write-Host 'Executando instalador silencioso do Node.js 22 LTS...'
  $p = Start-Process msiexec.exe -ArgumentList ('/i "' + $msiPath + '" /qn /norestart') -Wait -PassThru
  Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
  if ($p.ExitCode -ne 0) {
    throw ("Falha ao instalar Node.js MSI (codigo " + $p.ExitCode + "). Baixe manualmente em https://nodejs.org")
  }
  $nodeInfo = Find-Node
}

if (-not $nodeInfo) {
  throw 'Nao foi possivel validar Node.js 22+ com node:sqlite apos a instalacao. Feche e abra novamente como Administrador.'
}
$nodeExe = $nodeInfo.Path
$sqliteFlag = $nodeInfo.SqliteFlag
Write-Host ("Node.js ativo: " + $nodeExe + " (" + (& $nodeExe -v).Trim() + ")") -ForegroundColor Green

$npmExe = Join-Path (Split-Path $nodeExe -Parent) 'npm.cmd'
if (-not (Test-Path -LiteralPath $npmExe)) {
  $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($npmCmd) { $npmExe = $npmCmd.Source }
}

$envPath = Join-Path $dir '.env'
if (-not (Test-Path -LiteralPath $envPath)) {
  $b = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $sec = ([BitConverter]::ToString($b) -replace '-', '').ToLower()
  [IO.File]::WriteAllLines($envPath, @("PORT=$port", "VDESK_TOKEN_SECRET=$sec"), $utf8NoBom)
  Write-Host 'Arquivo .env criado.'
}

Write-Host "Liberando Firewall do Windows (TCP $port e UDP 41234)..."
$ErrorActionPreference = 'Continue'
try {
  Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*Acessa*' } | Remove-NetFirewallRule -ErrorAction SilentlyContinue
} catch {}
& netsh.exe advfirewall firewall delete rule name="vDesk Server TCP" 2>&1 | Out-Null
& netsh.exe advfirewall firewall delete rule name="vDesk LAN UDP" 2>&1 | Out-Null
& netsh.exe advfirewall firewall add rule name="vDesk Server TCP" dir=in action=allow protocol=TCP localport=$port 2>&1 | Out-Null
& netsh.exe advfirewall firewall add rule name="vDesk LAN UDP" dir=in action=allow protocol=UDP localport=41234 2>&1 | Out-Null

$tsxCli = Join-Path $dir 'node_modules\tsx\dist\cli.mjs'
if (-not (Test-Path -LiteralPath $tsxCli)) {
  Write-Host 'Instalando dependencias (npm install --legacy-peer-deps)...'
  & $npmExe install --legacy-peer-deps
  if ($LASTEXITCODE -ne 0) { throw 'Falha no npm install.' }
}

Write-Host 'Compilando painel administrativo (npm run build)...'
& $npmExe run build
if ($LASTEXITCODE -ne 0) { throw 'Falha no npm run build.' }

$ErrorActionPreference = 'Stop'
$q = [char]34
$logsDir = Join-Path $dir 'logs'
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$progDir = Join-Path $env:ProgramData 'vDesk\Servidor'
try {
  New-Item -ItemType Directory -Force -Path $progDir -ErrorAction Stop | Out-Null
  $probe = Join-Path $progDir '.write-test'
  [IO.File]::WriteAllText($probe, 'ok')
  Remove-Item $probe -Force -ErrorAction SilentlyContinue
} catch {
  $progDir = Join-Path $env:LOCALAPPDATA 'vDesk\Servidor'
  New-Item -ItemType Directory -Force -Path $progDir | Out-Null
}

$psRunner = Join-Path $progDir 'run-server.ps1'
$nodeArgStr = if ($sqliteFlag) {
  $sqliteFlag + ' "' + $tsxCli + '" server.ts'
} else {
  '"' + $tsxCli + '" server.ts'
}
$logOut = Join-Path $logsDir 'server.out.log'
$logErr = Join-Path $logsDir 'server.err.log'

$runPsContent = @(
  '$ErrorActionPreference = ''Continue'''
  '$env:NODE_ENV = ''production'''
  ("Set-Location -LiteralPath '" + $dir.Replace("'", "''") + "'")
  ("`$logOut = '" + $logOut.Replace("'", "''") + "'")
  ("`$logErr = '" + $logErr.Replace("'", "''") + "'")
  ("`$nodePath = '" + $nodeExe.Replace("'", "''") + "'")
  ("`$nodeArgStr = '" + $nodeArgStr.Replace("'", "''") + "'")
  'Start-Process -FilePath $nodePath -ArgumentList $nodeArgStr -WorkingDirectory (Get-Location).ProviderPath -WindowStyle Hidden -RedirectStandardOutput $logOut -RedirectStandardError $logErr -Wait'
)
[IO.File]::WriteAllLines($psRunner, $runPsContent, $utf8Bom)

$vbsClean = Join-Path $progDir 'start-hidden.vbs'
$vbsBody = 'CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""' + $psRunner + '""", 0, False'
[IO.File]::WriteAllText($vbsClean, $vbsBody, [Text.Encoding]::Default)

Write-Host 'Reiniciando instancia anterior (se houver) e ativando servidor...'
$ErrorActionPreference = 'Continue'
try {
  $procs = Get-WmiObject Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
  foreach ($pr in $procs) {
    if ($pr.CommandLine -and $pr.CommandLine -like '*server.ts*') {
      $pr.Terminate() | Out-Null
    }
  }
  Start-Sleep -Milliseconds 500
} catch {}

try {
  Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '*Acessa*' } | ForEach-Object {
    Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
} catch {}

$taskOk = $false
$trCmd = 'wscript.exe "' + $vbsClean + '"'
$trEsc = $trCmd.Replace('"', '\"')
Start-Process schtasks.exe -ArgumentList '/End /TN "vDeskServidor"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null

$p1 = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskServidor" /TR "' + $trEsc + '" /SC ONSTART /RU SYSTEM /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
if ($p1.ExitCode -eq 0) {
  $taskOk = $true
  Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskServidor"' -Wait -WindowStyle Hidden | Out-Null
} else {
  $p2 = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskServidor" /TR "' + $trEsc + '" /SC ONLOGON /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
  if ($p2.ExitCode -eq 0) {
    $taskOk = $true
    Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskServidor"' -Wait -WindowStyle Hidden | Out-Null
  } else {
    $p3 = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskServidor" /TR "' + $trEsc + '" /SC ONLOGON /F') -Wait -PassThru -WindowStyle Hidden
    if ($p3.ExitCode -eq 0) {
      $taskOk = $true
      Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskServidor"' -Wait -WindowStyle Hidden | Out-Null
    }
  }
}

if (-not $taskOk) {
  $regOk = $false
  try {
    New-Item -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run' -Force -ErrorAction Stop | Out-Null
    Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run' -Name 'vDeskServidor' -Value $trCmd -ErrorAction Stop
    $regOk = $true
  } catch { $regOk = $false }

  if (-not $regOk) {
    try {
      New-Item -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Force -ErrorAction Stop | Out-Null
      Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'vDeskServidor' -Value $trCmd -ErrorAction Stop
      $regOk = $true
    } catch { $regOk = $false }
  }

  try {
    $startupDir = [Environment]::GetFolderPath('Startup')
    if ($startupDir) {
      Get-ChildItem -LiteralPath $startupDir -Filter '*Acessa*.lnk' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
      $ws = New-Object -ComObject WScript.Shell
      $sc = $ws.CreateShortcut((Join-Path $startupDir 'vDeskServidor.lnk'))
      $sc.TargetPath = 'wscript.exe'
      $sc.Arguments = ('"' + $vbsClean + '"')
      $sc.WorkingDirectory = $progDir
      $sc.Save()
    }
  } catch {}

  if ($regOk) {
    Write-Host 'Inicializacao automatica registrada no usuario atual (HKCU Run / Startup).' -ForegroundColor Yellow
  }
}

$up = $false
for ($i = 0; $i -lt 6; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $c = New-Object Net.Sockets.TcpClient('127.0.0.1', [int]$port)
    $c.Close()
    $up = $true
    break
  } catch {}
}

if (-not $up) {
  Write-Host 'Iniciando servidor em segundo plano...'
  Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $psRunner + '"') -WindowStyle Hidden
}

$buildExeScript = Join-Path $dir 'scripts\build-windows-exes.ts'
if (Test-Path -LiteralPath $buildExeScript) {
  Write-Host 'Gerando executaveis nativos (.exe) na pasta Executaveis...' -ForegroundColor Yellow
  & $nodeExe $tsxCli $buildExeScript
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'Aviso: nao foi possivel compilar todos os .exe nesta etapa.' -ForegroundColor Yellow
  }
}

Write-Host "Aguardando servidor responder na porta $port..."
for ($i = 0; $i -lt 25; $i++) {
  Start-Sleep -Milliseconds 600
  try {
    $c = New-Object Net.Sockets.TcpClient('127.0.0.1', [int]$port)
    $c.Close()
    $up = $true
    break
  } catch {}
}

if (-not $up) {
  Write-Host "ERRO: servidor nao respondeu na porta $port." -ForegroundColor Red
  if (Test-Path -LiteralPath $logErr) {
    Write-Host '--- server.err.log ---' -ForegroundColor Yellow
    Get-Content -LiteralPath $logErr -Tail 30
  }
  if (Test-Path -LiteralPath $logOut) {
    Write-Host '--- server.out.log ---' -ForegroundColor Yellow
    Get-Content -LiteralPath $logOut -Tail 30
  }
  throw "Servidor nao iniciou na porta $port."
}

$nativeApp = Join-Path $dir 'Executaveis\vDesk-App.exe'
if (Test-Path -LiteralPath $nativeApp) {
  Write-Host ''
  Write-Host 'Servidor vDesk ativo! Abrindo aplicativo nativo...' -ForegroundColor Green
  Start-Process $nativeApp -ArgumentList '--install-shortcut'
} else {
  Write-Host ''
  Write-Host "Servidor vDesk ativo em http://localhost:$port" -ForegroundColor Green
  Start-Process "http://localhost:$port"
}
