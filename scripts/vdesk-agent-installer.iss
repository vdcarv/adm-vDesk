; Script de Instalador Silencioso — vDesk Estação
; Compilar no Windows com Inno Setup (ISCC.exe) após rodar: npm run build:installer

#define AppName "vDesk Estação"
#define AppVersion "1.0.0"
#define AppPublisher "vDesk"

[Setup]
AppId={{8D6B2A1E-9C43-4F81-A8E5-7410C1E2B390}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={commonpf}\vDesk\Estacao
DisableProgramGroupPage=yes
DisableDirPage=yes
DisableReadyPage=yes
OutputDir=..\dist-installer
OutputBaseFilename=vDesk-Estacao-Setup
Compression=lzma2
SolidCompression=yes
PrivilegesRequired=admin
; Descomente a linha abaixo após gerar assets/branding/vdesk.ico
; SetupIconFile=..\assets\branding\vdesk.ico
WizardStyle=modern

[Files]
Source: "..\dist-installer\agent\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Run]
; Instala silenciosamente e descobre o servidor automaticamente na rede local (zero chave, zero IP)
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""{app}\windows\install-service.ps1"" -ServerUrl ""{param:ServerUrl|}"" -GroupName ""{param:GroupName|Matriz — Administrativo}"""; Flags: runhidden waituntilterminated
