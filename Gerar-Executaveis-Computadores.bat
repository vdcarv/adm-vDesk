@echo off
chcp 65001 >nul
title Gerador de Executaveis para Computadores - vDesk
setlocal
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

pushd "%~dp0"
set "VDESK_DIR=%CD%"
echo ==========================================================
echo   vDesk - Criar Executaveis .EXE para Computadores
echo ==========================================================
echo.
set /p "VDESK_SERVER_IP=IP ou nome do servidor vDesk na rede (Enter = detectar IP local automaticamente): "

powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; $dir=$env:VDESK_DIR.TrimEnd('\'); function Find-Node { $cands = @(); $cmd = Get-Command node.exe -ErrorAction SilentlyContinue; if($cmd){ $cands += $cmd.Source }; if(Test-Path 'C:\Program Files\nodejs\node.exe'){ $cands += 'C:\Program Files\nodejs\node.exe' }; foreach($p in $cands){ try { $v = (& $p -v).Trim(); if($v -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20){ return $p } } catch {} }; return $null }; $nodeExe = Find-Node; if(-not $nodeExe){ Write-Host 'Instalando Node.js 22 LTS...' -ForegroundColor Yellow; $arch = if([Environment]::Is64BitOperatingSystem){'x64'}else{'x86'}; $msiUrl = 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-' + $arch + '.msi'; $msiPath = Join-Path $env:TEMP 'nodejs-v22-lts.msi'; Invoke-WebRequest -Uri $msiUrl -OutFile $msiPath -UseBasicParsing; $p = Start-Process msiexec.exe -ArgumentList ('/i \"' + $msiPath + '\" /qn /norestart') -Wait -PassThru; Remove-Item $msiPath -Force -ErrorAction SilentlyContinue; if($p.ExitCode -ne 0){ throw ('Falha ao instalar Node.js MSI (codigo ' + $p.ExitCode + ').') }; $nodeExe = Find-Node }; if(-not $nodeExe){ throw 'Node.js 20+ nao encontrado.' }; $npmExe = Join-Path (Split-Path $nodeExe -Parent) 'npm.cmd'; if(-not (Test-Path -LiteralPath $npmExe)){ $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue; if($npmCmd){ $npmExe = $npmCmd.Source } }; Set-Location -LiteralPath $dir; $ErrorActionPreference='Continue'; if(-not (Test-Path -LiteralPath (Join-Path $dir 'node_modules\tsx\dist\cli.mjs'))){ Write-Host 'Instalando dependencias (npm install --legacy-peer-deps)...'; & $npmExe install --legacy-peer-deps; if($LASTEXITCODE -ne 0){ throw 'Falha no npm install.' } }; & $nodeExe (Join-Path $dir 'node_modules\tsx\dist\cli.mjs') (Join-Path $dir 'scripts\build-windows-exes.ts'); if($LASTEXITCODE -ne 0){ throw 'Falha ao gerar os executaveis .EXE.' }; Start-Process explorer.exe (Join-Path $dir 'Executaveis')"

if errorlevel 1 (
  echo.
  echo Ocorreu um erro ao gerar os executaveis.
  popd
  pause
  exit /b 1
)

popd
echo.
echo Executaveis criados na pasta Executaveis\!
echo - vDesk-Estacao.exe      : instale nos computadores da rede
echo - Instalar-vDesk-App.exe : instalador completo do App para administradores
echo - vDesk-App.exe          : versao portatil do App vDesk
echo - vDesk-Servidor.exe     : configurador do servidor Windows
pause
exit /b 0
