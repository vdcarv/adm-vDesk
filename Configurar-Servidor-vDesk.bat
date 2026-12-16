@echo off
chcp 65001 >nul
title Configurar Servidor vDesk (Windows)
setlocal
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

pushd "%~dp0"
echo ==========================================================
echo   vDesk - Configuracao Direta no Servidor Windows
echo ==========================================================
echo Pasta detectada: %CD%
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\setup-windows-server.ps1"

if errorlevel 1 (
  echo.
  echo Ocorreu um erro durante a configuracao.
  popd
  pause
  exit /b 1
)

popd
echo.
echo Concluido!
echo - Aplicativo nativo aberto e fixado na Area de Trabalho (vDesk)
echo - Executaveis (.exe) prontos na pasta Executaveis\
pause
exit /b 0
