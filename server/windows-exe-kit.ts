import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getFailoverConfig } from './failover.ts';

export function buildServerConfiguratorBat(defaultPort = 3000): string {
  const psScript = `
$ErrorActionPreference = "Stop"
Write-Host "=== Configurador do Servidor vDesk ===" -ForegroundColor Green

$serverDir = Read-Host "Pasta do projeto vDesk no servidor (Enter para usar a pasta atual: $PWD)"
if ([string]::IsNullOrWhiteSpace($serverDir)) { $serverDir = "$PWD" }
if (-not (Test-Path (Join-Path $serverDir "server.ts"))) {
  throw "Arquivo server.ts nao encontrado em '$serverDir'. Execute dentro da pasta do projeto ou informe o caminho correto."
}

$portInput = Read-Host "Porta do servidor (Enter para $defaultPort)"
$port = if ([string]::IsNullOrWhiteSpace($portInput)) { "${defaultPort}" } else { $portInput.Trim() }

[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
function Find-Node22 {
  $cands = @()
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  if (Test-Path "C:\\Program Files\\nodejs\\node.exe") { $cands += "C:\\Program Files\\nodejs\\node.exe" }
  foreach ($p in $cands) {
    try {
      $v = (& $p -v).Trim()
      if ($v -match '^v(\\d+)\\.' -and [int]$Matches[1] -ge 22) { return $p }
    } catch {}
  }
  return $null
}

$nodeExe = Find-Node22
if (-not $nodeExe) {
  Write-Host "Instalando Node.js 22 LTS automaticamente..." -ForegroundColor Yellow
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
    Remove-Item $msiPath -Force -ErrorAction SilentlyContinue
    if ($p.ExitCode -ne 0) { throw ("Falha ao instalar Node.js MSI (codigo " + $p.ExitCode + ").") }
    $nodeExe = Find-Node22
  }
}
if (-not $nodeExe) {
  throw "Node.js 22+ nao encontrado. Instale nodejs.org e execute novamente."
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$npmExe = Join-Path (Split-Path $nodeExe -Parent) "npm.cmd"
$envPath = Join-Path $serverDir ".env"
if (-not (Test-Path -LiteralPath $envPath)) {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = ([BitConverter]::ToString($bytes) -replace "-", "").ToLower()
  $envLines = @(
    "PORT=$port",
    "VDESK_TOKEN_SECRET=$secret"
  )
  [IO.File]::WriteAllLines($envPath, $envLines, $utf8NoBom)
  Write-Host "Arquivo .env criado com chave de sessao segura."
}

Write-Host "Liberando Firewall do Windows (TCP $port e UDP 41234)..."
$ErrorActionPreference = "Continue"
& netsh.exe advfirewall firewall delete rule name="vDesk Server TCP" 2>&1 | Out-Null
& netsh.exe advfirewall firewall delete rule name="vDesk LAN UDP" 2>&1 | Out-Null
& netsh.exe advfirewall firewall add rule name="vDesk Server TCP" dir=in action=allow protocol=TCP localport=$port 2>&1 | Out-Null
& netsh.exe advfirewall firewall add rule name="vDesk LAN UDP" dir=in action=allow protocol=UDP localport=41234 2>&1 | Out-Null

Push-Location -LiteralPath $serverDir
try {
  if (-not (Test-Path -LiteralPath (Join-Path $serverDir "node_modules\\tsx\\dist\\cli.mjs"))) {
    Write-Host "Instalando dependencias do servidor..."
    & $npmExe install --legacy-peer-deps
    if ($LASTEXITCODE -ne 0) { throw "Falha no npm install." }
  }
  Write-Host "Compilando interface Web do vDesk..."
  & $npmExe run build
  if ($LASTEXITCODE -ne 0) { throw "Falha no npm run build." }
  $ErrorActionPreference = "Stop"
} finally {
  Pop-Location
}

$q = [char]34
$tsxCli = Join-Path $serverDir "node_modules\\tsx\\dist\\cli.mjs"
$batLines = @(
  "@echo off",
  "chcp 65001 >nul",
  ("cd /d " + $q + $serverDir + $q),
  "set NODE_ENV=production",
  ($q + $nodeExe + $q + " " + $q + $tsxCli + $q + " server.ts")
)
$cmdRunner = Join-Path $serverDir "start-vdesk-server.bat"
[IO.File]::WriteAllLines($cmdRunner, $batLines, $utf8NoBom)

$vbs = "CreateObject(" + $q + "WScript.Shell" + $q + ").Run " + $q + $q + $q + $cmdRunner + $q + $q + $q + ", 0, False"
$progDir = Join-Path $env:ProgramData "vDesk\\Servidor"
New-Item -ItemType Directory -Force -Path $progDir | Out-Null
$vbsClean = Join-Path $progDir "start-hidden.vbs"
[IO.File]::WriteAllText($vbsClean, $vbs, [Text.Encoding]::Default)

$ErrorActionPreference = "Continue"
try {
  $procs = Get-WmiObject Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
  foreach ($pr in $procs) {
    if ($pr.CommandLine -and $pr.CommandLine -like "*server.ts*") {
      $pr.Terminate() | Out-Null
    }
  }
} catch {}

$taskOk = $false
$trCmd = 'wscript.exe "' + $vbsClean + '"'
$trEsc = $trCmd.Replace('"', '\\"')
Start-Process schtasks.exe -ArgumentList '/End /TN "vDeskServidor"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null
$pCreate = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskServidor" /TR "' + $trEsc + '" /SC ONSTART /RU SYSTEM /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
if ($pCreate.ExitCode -eq 0) {
  $taskOk = $true
  Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskServidor"' -Wait -WindowStyle Hidden | Out-Null
} else {
  $pLogon = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskServidor" /TR "' + $trEsc + '" /SC ONLOGON /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
  if ($pLogon.ExitCode -eq 0) {
    $taskOk = $true
    Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskServidor"' -Wait -WindowStyle Hidden | Out-Null
  }
}
if (-not $taskOk) {
  try {
    New-Item -Path "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run" -Force | Out-Null
    Set-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run" -Name "vDeskServidor" -Value $trCmd
  } catch {}
}

$up = $false
for ($i = 0; $i -lt 6; $i++) {
  Start-Sleep -Milliseconds 600
  try {
    $c = New-Object Net.Sockets.TcpClient("127.0.0.1", [int]$port)
    $c.Close()
    $up = $true
    break
  } catch {}
}
if (-not $up) {
  Start-Process wscript.exe -ArgumentList ($q + $vbsClean + $q)
}

$ips = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -ne "127.0.0.1" -and $_.PrefixOrigin -ne "WellKnown" } | Select-Object -ExpandProperty IPAddress) -join ", "
Write-Host ""
Write-Host "Servidor vDesk configurado e ativo em segundo plano!" -ForegroundColor Green
Write-Host "Painel local: http://localhost:$port"
if ($ips) { Write-Host "IPs na rede da empresa: $ips (porta $port)" }
$nativeApp = Join-Path $serverDir "Executaveis\\vDesk-App.exe"
if (Test-Path -LiteralPath $nativeApp) {
  Start-Process $nativeApp -ArgumentList "--install-shortcut"
} else {
  Start-Process "http://localhost:$port"
}
`.trim();

  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');

  return [
    '@echo off',
    'title Configurador do Servidor vDesk',
    'setlocal',
    'net session >nul 2>&1',
    'if errorlevel 1 (',
    '  powershell -NoProfile -Command "Start-Process -FilePath \'%~f0\' -Verb RunAs"',
    '  exit /b 0',
    ')',
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encoded}`,
    'echo.',
    'pause',
    'exit /b 0',
    '',
  ].join('\r\n');
}

function getStationCSharpSource(): string {
  return `
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace VDeskStationInstaller
{
    public class StationInstallerForm : Form
    {
        private TextBox txtServerUrl;
        private TextBox txtGroup;
        private TextBox txtLog;
        private Button btnInstall;

        public StationInstallerForm(string initialUrl, string initialGroup)
        {
            Text = "vDesk Estacao — Instalador para Computadores";
            Width = 580;
            Height = 435;
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            BackColor = Color.FromArgb(11, 13, 17);
            ForeColor = Color.FromArgb(244, 245, 247);
            Font = new Font("Segoe UI", 9.5f);

            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream("vdesk.ico"))
                {
                    if (s != null) Icon = new Icon(s);
                }
            }
            catch { }

            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 68;
            header.BackColor = Color.FromArgb(14, 16, 21);
            header.Paint += delegate(object s, PaintEventArgs e)
            {
                using (SolidBrush br = new SolidBrush(Color.FromArgb(16, 185, 129)))
                {
                    e.Graphics.FillRectangle(br, 0, header.Height - 3, header.Width, 3);
                }
            };

            Label lblTitle = new Label();
            lblTitle.Text = "vDesk — Instalador nas Estacoes";
            lblTitle.ForeColor = Color.White;
            lblTitle.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(20, 12);

            Label lblSub = new Label();
            lblSub.Text = "Conecta este computador automaticamente ao servidor vDesk";
            lblSub.ForeColor = Color.FromArgb(156, 163, 175);
            lblSub.AutoSize = true;
            lblSub.Location = new Point(20, 38);

            header.Controls.Add(lblTitle);
            header.Controls.Add(lblSub);
            Controls.Add(header);

            Label lblUrl = new Label();
            lblUrl.Text = "Endereco WebSocket do Servidor vDesk:";
            lblUrl.ForeColor = Color.FromArgb(209, 213, 219);
            lblUrl.AutoSize = true;
            lblUrl.Location = new Point(20, 86);
            Controls.Add(lblUrl);

            txtServerUrl = new TextBox();
            txtServerUrl.Location = new Point(20, 108);
            txtServerUrl.Width = 528;
            txtServerUrl.BackColor = Color.FromArgb(19, 22, 29);
            txtServerUrl.ForeColor = Color.FromArgb(244, 245, 247);
            txtServerUrl.BorderStyle = BorderStyle.FixedSingle;
            txtServerUrl.Text = initialUrl;
            Controls.Add(txtServerUrl);

            Label lblGrp = new Label();
            lblGrp.Text = "Setor / Departamento deste computador:";
            lblGrp.ForeColor = Color.FromArgb(209, 213, 219);
            lblGrp.AutoSize = true;
            lblGrp.Location = new Point(20, 144);
            Controls.Add(lblGrp);

            txtGroup = new TextBox();
            txtGroup.Location = new Point(20, 166);
            txtGroup.Width = 528;
            txtGroup.BackColor = Color.FromArgb(19, 22, 29);
            txtGroup.ForeColor = Color.FromArgb(244, 245, 247);
            txtGroup.BorderStyle = BorderStyle.FixedSingle;
            txtGroup.Text = initialGroup;
            Controls.Add(txtGroup);

            btnInstall = new Button();
            btnInstall.Text = "Instalar e Conectar Este Computador";
            btnInstall.BackColor = Color.FromArgb(16, 185, 129);
            btnInstall.ForeColor = Color.White;
            btnInstall.FlatStyle = FlatStyle.Flat;
            btnInstall.FlatAppearance.BorderSize = 0;
            btnInstall.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            btnInstall.Cursor = Cursors.Hand;
            btnInstall.Location = new Point(20, 206);
            btnInstall.Width = 528;
            btnInstall.Height = 38;
            btnInstall.Click += delegate { RunInstallUi(); };
            Controls.Add(btnInstall);

            txtLog = new TextBox();
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.BackColor = Color.FromArgb(19, 22, 29);
            txtLog.ForeColor = Color.FromArgb(209, 213, 219);
            txtLog.BorderStyle = BorderStyle.FixedSingle;
            txtLog.Font = new Font("Consolas", 8.5f);
            txtLog.Location = new Point(20, 258);
            txtLog.Width = 528;
            txtLog.Height = 122;
            txtLog.Text = "Pronto para instalar em segundo plano com inicializacao automatica.";
            Controls.Add(txtLog);
        }

        private void Log(string msg)
        {
            txtLog.AppendText(Environment.NewLine + msg);
            Application.DoEvents();
        }

        private void RunInstallUi()
        {
            btnInstall.Enabled = false;
            txtLog.Clear();
            try
            {
                string serverUrl = txtServerUrl.Text.Trim();
                string groupName = txtGroup.Text.Trim();
                if (string.IsNullOrEmpty(serverUrl))
                {
                    Log("ERRO: Informe o endereco do servidor (ex.: ws://192.168.1.10:3000/ws/agent).");
                    return;
                }
                if (string.IsNullOrEmpty(groupName))
                {
                    groupName = "Matriz — Administrativo";
                }

                Program.InstallStation(serverUrl, groupName, delegate(string m) { Log(m); });
                MessageBox.Show(
                    "vDesk Estacao instalado com sucesso!\\nEste computador ja aparece na Grade ao Vivo.",
                    "vDesk Estacao",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                Close();
            }
            catch (Exception ex)
            {
                Log("ERRO: " + ex.Message);
                MessageBox.Show(
                    "Erro ao instalar vDesk Estacao:\\n" + ex.Message,
                    "vDesk Estacao",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
            finally
            {
                btnInstall.Enabled = true;
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            bool silent = false;
            foreach (string a in args)
            {
                if (a.Equals("/S", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("--silent", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("-silent", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
            }

            string cfgJson = ReadResourceText("vdesk.agent.config.json");
            string initialUrl = ExtractJsonField(cfgJson, "serverUrl", "");
            string initialGroup = ExtractJsonField(cfgJson, "groupName", "Matriz — Administrativo");
            string initialEnrollmentKey = ExtractJsonField(cfgJson, "enrollmentKey", "");

            if (!silent)
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new StationInstallerForm(initialUrl, initialGroup));
                return 0;
            }

            try
            {
                InstallStation(initialUrl, initialGroup, null, initialEnrollmentKey);
                return 0;
            }
            catch
            {
                return 1;
            }
        }

        public static void InstallStation(string serverUrl, string groupName, Action<string> log)
        {
            string cfgJson = ReadResourceText("vdesk.agent.config.json");
            string enrollmentKey = ExtractJsonField(cfgJson, "enrollmentKey", "");
            InstallStation(serverUrl, groupName, log, enrollmentKey);
        }

        public static void InstallStation(string serverUrl, string groupName, Action<string> log, string enrollmentKey)
        {
            if (log != null) log("Preparando pasta C:\\\\ProgramData\\\\vDesk\\\\Estacao...");
            string programData = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            string installDir = Path.Combine(programData, "vDesk", "Estacao");
            string winDir = Path.Combine(installDir, "windows");
            Directory.CreateDirectory(winDir);

            string safeUrl = serverUrl.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");
            string safeGroup = groupName.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");
            string enrollLine = "";
            if (!string.IsNullOrEmpty(enrollmentKey))
            {
                string safeKey = enrollmentKey.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"");
                enrollLine = ",\\r\\n  \\"enrollmentKey\\": \\"" + safeKey + "\\"";
            }
            string customCfg = "{\\r\\n  \\"serverUrl\\": \\"" + safeUrl + "\\",\\r\\n  \\"groupName\\": \\"" + safeGroup + "\\",\\r\\n  \\"thumbnailIntervalMs\\": 10000" + enrollLine + "\\r\\n}\\r\\n";
            File.WriteAllText(Path.Combine(installDir, "vdesk.agent.config.json"), customCfg, new UTF8Encoding(false));

            ExtractResource("vdesk-agent.cjs", Path.Combine(installDir, "vdesk-agent.cjs"));
            ExtractResource("screen-capture.ps1", Path.Combine(winDir, "screen-capture.ps1"));
            ExtractResource("input-bridge.ps1", Path.Combine(winDir, "input-bridge.ps1"));
            ExtractResource("lock-screen.ps1", Path.Combine(winDir, "lock-screen.ps1"));

            if (log != null) log("Verificando Node.js LTS...");
            string nodeExe = FindOrInstallNode(log);
            if (string.IsNullOrEmpty(nodeExe))
            {
                throw new InvalidOperationException("Node.js LTS nao encontrado. Instale nodejs.org nesta maquina e tente novamente.");
            }
            if (log != null) log("Node.js localizado: " + nodeExe);

            string agentCjs = Path.Combine(installDir, "vdesk-agent.cjs");
            string vbsPath = Path.Combine(installDir, "run-silent.vbs");
            string vbsBody =
                "Set sh = CreateObject(\\"WScript.Shell\\")\\r\\n" +
                "sh.CurrentDirectory = \\"" + installDir + "\\"\\r\\n" +
                "sh.Run \\"\\"\\"" + nodeExe + "\\"\\" \\"\\"" + agentCjs + "\\"\\"\\", 0, False\\r\\n";
            File.WriteAllText(vbsPath, vbsBody, Encoding.Default);

            if (log != null) log("Registrando inicializacao automatica e conectando ao servidor...");
            string psCmd =
                "$ErrorActionPreference = 'Continue';\\n" +
                "try {\\n" +
                "  Start-Process schtasks.exe -ArgumentList '/End /TN \\"vDeskEstacao\\"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null;\\n" +
                "  Unregister-ScheduledTask -TaskName 'vDeskEstacao' -Confirm:$false -ErrorAction SilentlyContinue;\\n" +
                "  Start-Process schtasks.exe -ArgumentList '/Delete /TN \\"vDeskEstacao\\" /F' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null;\\n" +
                "  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'vdesk-*' } | Stop-Process -Force -ErrorAction SilentlyContinue;\\n" +
                "  $procs = Get-WmiObject Win32_Process -Filter \\"Name='node.exe'\\" -ErrorAction SilentlyContinue;\\n" +
                "  foreach ($pr in $procs) { if ($pr.CommandLine -and ($pr.CommandLine -like '*vdesk-agent.cjs*' -or $pr.CommandLine -like '*agent.cjs*')) { $pr.Terminate() | Out-Null } }\\n" +
                "  Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '*Acessa*' } | ForEach-Object { Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue };\\n" +
                "  Start-Sleep -Milliseconds 350;\\n" +
                "} catch {}\\n" +
                "$dir = '" + installDir.Replace("'", "''") + "';\\n" +
                "$vbs = '" + vbsPath.Replace("'", "''") + "';\\n" +
                "$trCmd = 'wscript.exe \\"' + $vbs + '\\"';\\n" +
                "$trEsc = $trCmd.Replace('\\"', '\\\\\\"');\\n" +
                "$taskOk = $false;\\n" +
                "$p1 = Start-Process schtasks.exe -ArgumentList ('/Create /TN \\"vDeskEstacao\\" /TR \\"' + $trEsc + '\\" /SC ONLOGON /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden;\\n" +
                "if ($p1.ExitCode -eq 0) { $taskOk = $true } else {\\n" +
                "  $p2 = Start-Process schtasks.exe -ArgumentList ('/Create /TN \\"vDeskEstacao\\" /TR \\"' + $trEsc + '\\" /SC ONLOGON /F') -Wait -PassThru -WindowStyle Hidden;\\n" +
                "  if ($p2.ExitCode -eq 0) { $taskOk = $true }\\n" +
                "}\\n" +
                "if ($taskOk) { try { $stSet = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -Hidden -ErrorAction Stop; Set-ScheduledTask -TaskName 'vDeskEstacao' -Settings $stSet -ErrorAction Stop | Out-Null } catch {} }\\n" +
                "try {\\n" +
                "  Remove-ItemProperty -Path 'HKCU:\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run' -Name 'vDeskEstacao' -ErrorAction SilentlyContinue;\\n" +
                "  Remove-ItemProperty -Path 'HKLM:\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run' -Name 'vDeskEstacao' -ErrorAction SilentlyContinue;\\n" +
                "  if (-not $taskOk) {\\n" +
                "    New-Item -Path 'HKCU:\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run' -Force | Out-Null;\\n" +
                "    Set-ItemProperty -Path 'HKCU:\\\\Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run' -Name 'vDeskEstacao' -Value $trCmd;\\n" +
                "  }\\n" +
                "} catch {}\\n" +
                "$running = $false;\\n" +
                "if ($taskOk) {\\n" +
                "  Start-Process schtasks.exe -ArgumentList '/Run /TN \\"vDeskEstacao\\"' -Wait -WindowStyle Hidden | Out-Null;\\n" +
                "  for ($w = 0; $w -lt 8; $w++) {\\n" +
                "    Start-Sleep -Milliseconds 350;\\n" +
                "    try { $procs2 = Get-WmiObject Win32_Process -Filter \\"Name='node.exe'\\" -ErrorAction SilentlyContinue; foreach ($pr in $procs2) { if ($pr.CommandLine -and $pr.CommandLine -like '*vdesk-agent.cjs*') { $running = $true } } } catch {}\\n" +
                "    if ($running) { break }\\n" +
                "  }\\n" +
                "}\\n" +
                "if (-not $running) { Start-Process wscript.exe -ArgumentList ('\\"' + $vbs + '\\"') -WorkingDirectory $dir }\\n" +
                "try {\\n" +
                "  $wsShell = New-Object -ComObject WScript.Shell;\\n" +
                "  $progDir = Join-Path ([Environment]::GetFolderPath('Programs')) 'vDesk';\\n" +
                "  New-Item -ItemType Directory -Force -Path $progDir | Out-Null;\\n" +
                "  $sc = $wsShell.CreateShortcut((Join-Path $progDir 'vDesk - Meu ID.lnk'));\\n" +
                "  $sc.TargetPath = '" + Path.Combine(installDir, "vdesk-meu-id.exe").Replace("'", "''") + "';\\n" +
                "  $sc.Arguments = '--show';\\n" +
                "  $sc.WorkingDirectory = '" + installDir.Replace("'", "''") + "';\\n" +
                "  $sc.Description = 'Ver Meu ID de Acesso vDesk';\\n" +
                "  $sc.Save();\\n" +
                "} catch {}\\n";

            string encPs = Convert.ToBase64String(Encoding.Unicode.GetBytes(psCmd));
            ProcessStartInfo psi = new ProcessStartInfo("powershell.exe",
                "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encPs);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            using (Process proc = Process.Start(psi))
            {
                proc.WaitForExit();
            }

            try
            {
                Uri srvUri = new Uri(serverUrl.Replace("ws://", "http://").Replace("wss://", "https://"));
                int srvPort = srvUri.Port > 0 ? srvUri.Port : (srvUri.Scheme.Equals("https", StringComparison.OrdinalIgnoreCase) ? 443 : 80);
                using (System.Net.Sockets.TcpClient tcp = new System.Net.Sockets.TcpClient())
                {
                    IAsyncResult ar = tcp.BeginConnect(srvUri.Host, srvPort, null, null);
                    if (ar.AsyncWaitHandle.WaitOne(2500))
                    {
                        tcp.EndConnect(ar);
                        if (log != null) log("Conexao TCP com servidor " + srvUri.Host + ":" + srvPort + " confirmada!");
                    }
                    else
                    {
                        if (log != null) log("AVISO: Servidor " + srvUri.Host + ":" + srvPort + " nao respondeu na rede agora.");
                    }
                }
            }
            catch (Exception netEx)
            {
                if (log != null) log("AVISO de rede: " + netEx.Message);
            }

            string idFile = Path.Combine(installDir, "data", ".agent-access-code");
            for (int w = 0; w < 8; w++)
            {
                if (File.Exists(idFile)) break;
                System.Threading.Thread.Sleep(350);
            }
            if (File.Exists(idFile))
            {
                try
                {
                    string raw = File.ReadAllText(idFile, Encoding.UTF8);
                    StringBuilder sbId = new StringBuilder();
                    for (int ci = 0; ci < raw.Length; ci++)
                    {
                        if (raw[ci] >= '0' && raw[ci] <= '9') sbId.Append(raw[ci]);
                    }
                    string d = sbId.ToString();
                    if (d.Length == 9 && log != null)
                    {
                        log("SEU ID DE ACESSO VDESK: " + d.Substring(0, 3) + " " + d.Substring(3, 3) + " " + d.Substring(6, 3));
                    }
                }
                catch { }
            }

            if (log != null) log("Agente vDesk instalado e ativo em segundo plano (icone na bandeja mostra seu ID)!");
        }

        private static string ReadResourceText(string resourceName)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null) return "";
                using (StreamReader sr = new StreamReader(stream, Encoding.UTF8))
                {
                    return sr.ReadToEnd();
                }
            }
        }

        private static string ExtractJsonField(string json, string key, string fallback)
        {
            if (string.IsNullOrEmpty(json)) return fallback;
            Match m = Regex.Match(json, "\\"" + Regex.Escape(key) + "\\"\\\\s*:\\\\s*\\"([^\\"]*)\\"");
            return m.Success ? m.Groups[1].Value : fallback;
        }

        private static void ExtractResource(string resourceName, string destPath)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("Recurso ausente: " + resourceName);
                }
                using (FileStream fs = new FileStream(destPath, FileMode.Create, FileAccess.Write))
                {
                    stream.CopyTo(fs);
                }
            }
        }

        private static string FindOrInstallNode(Action<string> log)
        {
            string pfNode = @"C:\Program Files\nodejs\node.exe";
            if (File.Exists(pfNode)) return pfNode;

            string fromPath = ResolveInPath("node.exe");
            if (!string.IsNullOrEmpty(fromPath)) return fromPath;

            string winget = ResolveInPath("winget.exe");
            if (!string.IsNullOrEmpty(winget))
            {
                try
                {
                    if (log != null) log("Instalando Node.js via winget...");
                    ProcessStartInfo psi = new ProcessStartInfo(winget,
                        "install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements");
                    psi.CreateNoWindow = true;
                    psi.UseShellExecute = false;
                    using (Process p = Process.Start(psi))
                    {
                        p.WaitForExit();
                    }
                }
                catch { }
            }

            if (File.Exists(pfNode)) return pfNode;

            try
            {
                if (log != null) log("Baixando instalador Node.js 22 LTS...");
                string arch = Environment.Is64BitOperatingSystem ? "x64" : "x86";
                string psDl = "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " +
                    "$msi = Join-Path $env:TEMP 'nodejs-v22-lts.msi'; " +
                    "Invoke-WebRequest -Uri 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-" + arch + ".msi' -OutFile $msi -UseBasicParsing; " +
                    "Start-Process msiexec.exe -ArgumentList ('/i \\"' + $msi + '\\" /qn /norestart') -Wait | Out-Null; " +
                    "Remove-Item $msi -Force -ErrorAction SilentlyContinue";
                string encDl = Convert.ToBase64String(Encoding.Unicode.GetBytes(psDl));
                ProcessStartInfo psiDl = new ProcessStartInfo("powershell.exe",
                    "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encDl);
                psiDl.CreateNoWindow = true;
                psiDl.UseShellExecute = false;
                using (Process p = Process.Start(psiDl))
                {
                    p.WaitForExit();
                }
            }
            catch { }

            if (File.Exists(pfNode)) return pfNode;
            return ResolveInPath("node.exe");
        }

        private static string ResolveInPath(string exeName)
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = pathEnv.Split(';');
            foreach (string dir in parts)
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir.Trim(), exeName);
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }
    }
}
`.trim();
}

function getPanelDesktopCSharpSource(): string {
  const csPath = path.resolve(process.cwd(), 'desktop', 'VDeskDesktop.cs');
  if (!fs.existsSync(csPath)) {
    throw new Error('Arquivo desktop/VDeskDesktop.cs não encontrado.');
  }
  return fs.readFileSync(csPath, 'utf8');
}

function getPanelInstallerCSharpSource(): string {
  return `
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace VDeskPanelInstaller
{
    public class PanelInstallerForm : Form
    {
        private TextBox txtServerUrl;
        private CheckBox chkShortcuts;
        private CheckBox chkLaunchAfter;
        private Button btnInstall;
        private ProgressBar progressBar;
        private Label lblStatus;
        private TextBox txtLog;

        public PanelInstallerForm(string initialUrl)
        {
            Text = "Instalador App vDesk";
            Width = 570;
            Height = 470;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(11, 13, 17);
            ForeColor = Color.FromArgb(244, 245, 247);

            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream("vdesk.ico"))
                {
                    if (s != null) Icon = new Icon(s);
                }
            }
            catch { }

            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 76;
            header.BackColor = Color.FromArgb(14, 16, 21);
            header.Paint += delegate(object s, PaintEventArgs e)
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (SolidBrush em = new SolidBrush(Color.FromArgb(16, 185, 129)))
                {
                    e.Graphics.FillRectangle(em, 0, 73, header.Width, 3);
                }
                using (SolidBrush sq = new SolidBrush(Color.FromArgb(20, 24, 32)))
                using (Pen border = new Pen(Color.FromArgb(39, 44, 55), 1.5f))
                {
                    e.Graphics.FillRectangle(sq, 20, 14, 46, 46);
                    e.Graphics.DrawRectangle(border, 20, 14, 46, 46);
                }
                using (Pen eyePen = new Pen(Color.FromArgb(52, 211, 153), 2.5f))
                {
                    e.Graphics.DrawArc(eyePen, 26, 24, 34, 26, 195, 150);
                    e.Graphics.DrawArc(eyePen, 26, 24, 34, 26, 15, 150);
                    e.Graphics.DrawEllipse(eyePen, 35, 29, 16, 16);
                }
                using (SolidBrush dot = new SolidBrush(Color.FromArgb(110, 255, 180)))
                {
                    e.Graphics.FillEllipse(dot, 40, 34, 6, 6);
                }
            };

            Label lblTitle = new Label();
            lblTitle.Text = "vDesk — Instalador do App TI";
            lblTitle.ForeColor = Color.White;
            lblTitle.Font = new Font("Segoe UI", 12.5f, FontStyle.Bold);
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(78, 16);
            header.Controls.Add(lblTitle);

            Label lblSub = new Label();
            lblSub.Text = "Instala o aplicativo nativo de monitoramento e controle remoto neste computador";
            lblSub.ForeColor = Color.FromArgb(156, 163, 175);
            lblSub.Font = new Font("Segoe UI", 8.8f);
            lblSub.AutoSize = true;
            lblSub.Location = new Point(78, 42);
            header.Controls.Add(lblSub);

            Controls.Add(header);

            Label lblUrl = new Label();
            lblUrl.Text = "Endereco do Servidor vDesk (pre-configurado):";
            lblUrl.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblUrl.ForeColor = Color.FromArgb(209, 213, 219);
            lblUrl.AutoSize = true;
            lblUrl.Location = new Point(24, 96);
            Controls.Add(lblUrl);

            txtServerUrl = new TextBox();
            txtServerUrl.Text = initialUrl;
            txtServerUrl.BackColor = Color.FromArgb(19, 22, 29);
            txtServerUrl.ForeColor = Color.FromArgb(244, 245, 247);
            txtServerUrl.BorderStyle = BorderStyle.FixedSingle;
            txtServerUrl.Font = new Font("Segoe UI", 9.5f);
            txtServerUrl.Location = new Point(24, 118);
            txtServerUrl.Width = 506;
            Controls.Add(txtServerUrl);

            string installDir = Program.GetInstallDir();
            Label lblDir = new Label();
            lblDir.Text = "Pasta de instalacao: " + installDir;
            lblDir.Font = new Font("Segoe UI", 8.5f);
            lblDir.ForeColor = Color.FromArgb(156, 163, 175);
            lblDir.AutoSize = true;
            lblDir.Location = new Point(24, 150);
            Controls.Add(lblDir);

            chkShortcuts = new CheckBox();
            chkShortcuts.Text = "Criar atalho na Area de Trabalho e no Menu Iniciar";
            chkShortcuts.Checked = true;
            chkShortcuts.ForeColor = Color.FromArgb(229, 231, 235);
            chkShortcuts.Font = new Font("Segoe UI", 9f);
            chkShortcuts.AutoSize = true;
            chkShortcuts.Location = new Point(24, 178);
            Controls.Add(chkShortcuts);

            chkLaunchAfter = new CheckBox();
            chkLaunchAfter.Text = "Abrir o aplicativo vDesk ao concluir";
            chkLaunchAfter.Checked = true;
            chkLaunchAfter.ForeColor = Color.FromArgb(229, 231, 235);
            chkLaunchAfter.Font = new Font("Segoe UI", 9f);
            chkLaunchAfter.AutoSize = true;
            chkLaunchAfter.Location = new Point(24, 204);
            Controls.Add(chkLaunchAfter);

            progressBar = new ProgressBar();
            progressBar.Location = new Point(24, 236);
            progressBar.Width = 506;
            progressBar.Height = 18;
            progressBar.Style = ProgressBarStyle.Marquee;
            progressBar.Visible = false;
            Controls.Add(progressBar);

            lblStatus = new Label();
            lblStatus.Text = "Pronto para instalar com configuracao automatica do servidor.";
            lblStatus.Font = new Font("Segoe UI", 8.8f);
            lblStatus.ForeColor = Color.FromArgb(156, 163, 175);
            lblStatus.AutoSize = true;
            lblStatus.Location = new Point(24, 260);
            Controls.Add(lblStatus);

            txtLog = new TextBox();
            txtLog.Location = new Point(24, 286);
            txtLog.Width = 506;
            txtLog.Height = 76;
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.BackColor = Color.FromArgb(19, 22, 29);
            txtLog.ForeColor = Color.FromArgb(209, 213, 219);
            txtLog.BorderStyle = BorderStyle.FixedSingle;
            txtLog.Font = new Font("Consolas", 8.5f);
            Controls.Add(txtLog);

            btnInstall = new Button();
            btnInstall.Text = "Instalar App vDesk";
            btnInstall.Width = 210;
            btnInstall.Height = 38;
            btnInstall.Location = new Point(320, 374);
            btnInstall.BackColor = Color.FromArgb(16, 185, 129);
            btnInstall.ForeColor = Color.White;
            btnInstall.FlatStyle = FlatStyle.Flat;
            btnInstall.FlatAppearance.BorderSize = 0;
            btnInstall.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            btnInstall.Cursor = Cursors.Hand;
            btnInstall.Click += delegate { BeginInstall(); };
            Controls.Add(btnInstall);
        }

        private void AppendLog(string text)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(AppendLog), text);
                return;
            }
            lblStatus.Text = text;
            txtLog.AppendText(text + Environment.NewLine);
        }

        private void BeginInstall()
        {
            string url = txtServerUrl.Text.Trim();
            bool shortcuts = chkShortcuts.Checked;
            bool launchAfter = chkLaunchAfter.Checked;
            if (string.IsNullOrEmpty(url))
            {
                MessageBox.Show("Informe o endereco do servidor vDesk.", "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            btnInstall.Enabled = false;
            progressBar.Visible = true;
            txtLog.Clear();

            Thread t = new Thread(delegate()
            {
                try
                {
                    string installedExe = Program.InstallDesktopApp(url, shortcuts, AppendLog);
                    BeginInvoke((MethodInvoker)delegate
                    {
                        progressBar.Visible = false;
                        btnInstall.Enabled = true;
                        if (launchAfter && File.Exists(installedExe))
                        {
                            try { Process.Start(installedExe); } catch { }
                            Close();
                        }
                        else
                        {
                            MessageBox.Show("vDesk instalado com sucesso!", "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Information);
                            Close();
                        }
                    });
                }
                catch (Exception ex)
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        progressBar.Visible = false;
                        btnInstall.Enabled = true;
                        lblStatus.Text = "Falha na instalacao.";
                        AppendLog("ERRO: " + ex.Message);
                        MessageBox.Show("Erro ao instalar: " + ex.Message, "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    });
                }
            });
            t.IsBackground = true;
            t.Start();
        }
    }

    internal static class Program
    {
        public static string GetInstallDir()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "vDesk",
                "Desktop"
            );
        }

        [STAThread]
        private static int Main(string[] args)
        {
            bool silent = false;
            bool uninstall = false;
            foreach (string a in args)
            {
                if (a.Equals("/S", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("--silent", StringComparison.OrdinalIgnoreCase) ||
                    a.Equals("-silent", StringComparison.OrdinalIgnoreCase))
                {
                    silent = true;
                }
                else if (a.Equals("--uninstall", StringComparison.OrdinalIgnoreCase) ||
                         a.Equals("/uninstall", StringComparison.OrdinalIgnoreCase))
                {
                    uninstall = true;
                }
            }

            if (uninstall)
            {
                return RunUninstall(silent);
            }

            string cfgJson = ReadResourceText("vdesk.desktop.config.json");
            string initialUrl = ExtractJsonField(cfgJson, "serverUrl", "http://localhost:3000");

            if (!silent)
            {
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new PanelInstallerForm(initialUrl));
                return 0;
            }

            try
            {
                InstallDesktopApp(initialUrl, true, null);
                return 0;
            }
            catch
            {
                return 1;
            }
        }

        public static string InstallDesktopApp(string serverUrl, bool createShortcuts, Action<string> log)
        {
            string appDir = GetInstallDir();
            if (log != null) log("Preparando pasta " + appDir + "...");
            Directory.CreateDirectory(appDir);

            if (log != null) log("Encerrando versoes abertas do aplicativo...");
            KillRunningDesktopApp();

            string installedExe = Path.Combine(appDir, "vDesk-App.exe");
            string icoPath = Path.Combine(appDir, "vdesk.ico");
            string uninstallExe = Path.Combine(appDir, "Uninstall-vDesk.exe");

            if (log != null) log("Extraindo vDesk-App.exe e icones...");
            ExtractResource("vDesk-App.exe", installedExe);
            ExtractResource("vdesk.ico", icoPath);

            File.WriteAllText(Path.Combine(appDir, "server-url.txt"), serverUrl.Trim(), new UTF8Encoding(false));

            string selfExe = Assembly.GetExecutingAssembly().Location;
            if (!string.IsNullOrEmpty(selfExe) && File.Exists(selfExe) && !selfExe.Equals(uninstallExe, StringComparison.OrdinalIgnoreCase))
            {
                try { File.Copy(selfExe, uninstallExe, true); } catch { }
            }

            if (createShortcuts)
            {
                if (log != null) log("Criando atalhos na Area de Trabalho e Menu Iniciar...");
                CreateShortcuts(installedExe, appDir, icoPath);
            }

            if (log != null) log("Registrando em Aplicativos Instalados do Windows...");
            RegisterUninstaller(appDir, icoPath, uninstallExe);

            if (log != null) log("Instalacao concluida com sucesso!");
            return installedExe;
        }

        private static void KillRunningDesktopApp()
        {
            try
            {
                foreach (Process p in Process.GetProcesses())
                {
                    try
                    {
                        string nm = p.ProcessName;
                        if (nm.Equals("vDesk-App", StringComparison.OrdinalIgnoreCase) ||
                            nm.StartsWith("AcessaLe", StringComparison.OrdinalIgnoreCase))
                        {
                            p.Kill();
                            p.WaitForExit(1500);
                        }
                    }
                    catch { }
                }
                Thread.Sleep(250);
            }
            catch { }
        }

        private static void CreateShortcuts(string targetExe, string workDir, string icoPath)
        {
            try
            {
                string desktopDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                foreach (string oldLnk in Directory.GetFiles(desktopDir, "*Acessa*.lnk"))
                {
                    try { File.Delete(oldLnk); } catch { }
                }
            }
            catch { }

            string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "vDesk.lnk");
            string startMenuDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "vDesk");
            Directory.CreateDirectory(startMenuDir);
            string startMenuLnk = Path.Combine(startMenuDir, "vDesk.lnk");

            string ps =
                "$ws = New-Object -ComObject WScript.Shell; " +
                "foreach($p in @('" + desktopLnk.Replace("'", "''") + "', '" + startMenuLnk.Replace("'", "''") + "')){ " +
                "$sc = $ws.CreateShortcut($p); " +
                "$sc.TargetPath = '" + targetExe.Replace("'", "''") + "'; " +
                "$sc.WorkingDirectory = '" + workDir.Replace("'", "''") + "'; " +
                "$sc.IconLocation = '" + icoPath.Replace("'", "''") + ",0'; " +
                "$sc.Description = 'vDesk — Monitoramento e Controle Remoto'; " +
                "$sc.Save(); " +
                "}";
            string encPs = Convert.ToBase64String(Encoding.Unicode.GetBytes(ps));
            ProcessStartInfo psi = new ProcessStartInfo("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encPs);
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            using (Process proc = Process.Start(psi))
            {
                proc.WaitForExit();
            }
        }

        private static void RegisterUninstaller(string appDir, string icoPath, string uninstallExe)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(@"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\vDeskDesktop"))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayName", "vDesk — Acesso Remoto (App TI)");
                        key.SetValue("DisplayVersion", "2.0.0");
                        key.SetValue("Publisher", "vDesk");
                        key.SetValue("InstallLocation", appDir);
                        key.SetValue("DisplayIcon", icoPath);
                        key.SetValue("UninstallString", "\\"" + uninstallExe + "\\" --uninstall");
                        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    }
                }
            }
            catch { }
        }

        private static int RunUninstall(bool silent)
        {
            if (!silent)
            {
                if (MessageBox.Show("Deseja desinstalar o aplicativo vDesk deste computador?", "Desinstalar vDesk", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
                {
                    return 0;
                }
            }
            KillRunningDesktopApp();
            try
            {
                string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "vDesk.lnk");
                if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
                string startMenuLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "vDesk", "vDesk.lnk");
                if (File.Exists(startMenuLnk)) File.Delete(startMenuLnk);
            }
            catch { }
            try
            {
                Registry.CurrentUser.DeleteSubKeyTree(@"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\vDeskDesktop", false);
            }
            catch { }
            string appDir = GetInstallDir();
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", "/c ping 127.0.0.1 -n 3 >nul & rmdir /s /q \\"" + appDir + "\\"");
                psi.CreateNoWindow = true;
                psi.UseShellExecute = false;
                Process.Start(psi);
            }
            catch { }
            if (!silent)
            {
                MessageBox.Show("vDesk desinstalado com sucesso.", "vDesk", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            return 0;
        }

        private static string ReadResourceText(string resourceName)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null) return "";
                using (StreamReader sr = new StreamReader(stream, Encoding.UTF8))
                {
                    return sr.ReadToEnd();
                }
            }
        }

        private static string ExtractJsonField(string json, string key, string fallback)
        {
            if (string.IsNullOrEmpty(json)) return fallback;
            Match m = Regex.Match(json, "\\"" + Regex.Escape(key) + "\\"\\\\s*:\\\\s*\\"([^\\"]*)\\"");
            return m.Success ? m.Groups[1].Value : fallback;
        }

        private static void ExtractResource(string resourceName, string destPath)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null)
                {
                    throw new InvalidOperationException("Recurso ausente: " + resourceName);
                }
                using (FileStream fs = new FileStream(destPath, FileMode.Create, FileAccess.Write))
                {
                    stream.CopyTo(fs);
                }
            }
        }
    }
}
`.trim();
}

function getServerConfiguratorCSharpSource(defaultPort = 3000): string {
  return `
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Windows.Forms;

namespace VDeskServerSetup
{
    public class ServerConfigForm : Form
    {
        private TextBox txtFolder;
        private TextBox txtPort;
        private CheckBox chkFirewall;
        private CheckBox chkAutoStart;
        private CheckBox chkBuild;
        private TextBox txtLog;
        private Button btnApply;

        public ServerConfigForm()
        {
            Text = "Configurador do Servidor vDesk";
            Width = 620;
            Height = 495;
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            BackColor = Color.FromArgb(11, 13, 17);
            ForeColor = Color.FromArgb(244, 245, 247);
            Font = new Font("Segoe UI", 9.5f);

            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 68;
            header.BackColor = Color.FromArgb(14, 16, 21);
            header.Paint += delegate(object s, PaintEventArgs e)
            {
                using (SolidBrush br = new SolidBrush(Color.FromArgb(16, 185, 129)))
                {
                    e.Graphics.FillRectangle(br, 0, header.Height - 3, header.Width, 3);
                }
            };
            Label lblTitle = new Label();
            lblTitle.Text = "vDesk — Configurador Direto do Servidor";
            lblTitle.ForeColor = Color.White;
            lblTitle.Font = new Font("Segoe UI", 12f, FontStyle.Bold);
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(20, 12);
            Label lblSub = new Label();
            lblSub.Text = "Configure porta, firewall, compilacao e servico automatico do servidor";
            lblSub.ForeColor = Color.FromArgb(156, 163, 175);
            lblSub.AutoSize = true;
            lblSub.Location = new Point(20, 38);
            header.Controls.Add(lblTitle);
            header.Controls.Add(lblSub);
            Controls.Add(header);

            Label lblDir = new Label();
            lblDir.Text = "Pasta do projeto servidor (onde esta o arquivo server.ts):";
            lblDir.ForeColor = Color.FromArgb(209, 213, 219);
            lblDir.AutoSize = true;
            lblDir.Location = new Point(20, 84);
            Controls.Add(lblDir);

            txtFolder = new TextBox();
            txtFolder.Location = new Point(20, 106);
            txtFolder.Width = 470;
            txtFolder.BackColor = Color.FromArgb(19, 22, 29);
            txtFolder.ForeColor = Color.FromArgb(244, 245, 247);
            txtFolder.BorderStyle = BorderStyle.FixedSingle;
            txtFolder.Text = DetectServerFolder();
            Controls.Add(txtFolder);

            Button btnBrowse = new Button();
            btnBrowse.Text = "Procurar...";
            btnBrowse.Location = new Point(500, 104);
            btnBrowse.Width = 88;
            btnBrowse.Height = 26;
            btnBrowse.BackColor = Color.FromArgb(26, 30, 38);
            btnBrowse.ForeColor = Color.FromArgb(244, 245, 247);
            btnBrowse.FlatStyle = FlatStyle.Flat;
            btnBrowse.FlatAppearance.BorderColor = Color.FromArgb(39, 44, 55);
            btnBrowse.Click += delegate
            {
                using (FolderBrowserDialog fbd = new FolderBrowserDialog())
                {
                    if (fbd.ShowDialog() == DialogResult.OK)
                    {
                        txtFolder.Text = fbd.SelectedPath;
                    }
                }
            };
            Controls.Add(btnBrowse);

            Label lblPort = new Label();
            lblPort.Text = "Porta TCP do Servidor:";
            lblPort.ForeColor = Color.FromArgb(209, 213, 219);
            lblPort.AutoSize = true;
            lblPort.Location = new Point(20, 144);
            Controls.Add(lblPort);

            txtPort = new TextBox();
            txtPort.Location = new Point(170, 141);
            txtPort.Width = 90;
            txtPort.BackColor = Color.FromArgb(19, 22, 29);
            txtPort.ForeColor = Color.FromArgb(244, 245, 247);
            txtPort.BorderStyle = BorderStyle.FixedSingle;
            txtPort.Text = "${defaultPort}";
            Controls.Add(txtPort);

            chkFirewall = new CheckBox();
            chkFirewall.Text = "Liberar Firewall do Windows (TCP " + txtPort.Text + " e UDP 41234)";
            chkFirewall.ForeColor = Color.FromArgb(229, 231, 235);
            chkFirewall.Checked = true;
            chkFirewall.AutoSize = true;
            chkFirewall.Location = new Point(20, 178);
            Controls.Add(chkFirewall);

            chkBuild = new CheckBox();
            chkBuild.Text = "Instalar dependencias e compilar servidor (npm install + npm run build)";
            chkBuild.ForeColor = Color.FromArgb(229, 231, 235);
            chkBuild.Checked = true;
            chkBuild.AutoSize = true;
            chkBuild.Location = new Point(20, 206);
            Controls.Add(chkBuild);

            chkAutoStart = new CheckBox();
            chkAutoStart.Text = "Registrar e iniciar servico automatico com o Windows (segundo plano)";
            chkAutoStart.ForeColor = Color.FromArgb(229, 231, 235);
            chkAutoStart.Checked = true;
            chkAutoStart.AutoSize = true;
            chkAutoStart.Location = new Point(20, 234);
            Controls.Add(chkAutoStart);

            btnApply = new Button();
            btnApply.Text = "Configurar e Iniciar Servidor Agora";
            btnApply.BackColor = Color.FromArgb(16, 185, 129);
            btnApply.ForeColor = Color.White;
            btnApply.FlatStyle = FlatStyle.Flat;
            btnApply.FlatAppearance.BorderSize = 0;
            btnApply.Font = new Font("Segoe UI", 10f, FontStyle.Bold);
            btnApply.Cursor = Cursors.Hand;
            btnApply.Location = new Point(20, 270);
            btnApply.Width = 568;
            btnApply.Height = 38;
            btnApply.Click += delegate { RunConfiguration(); };
            Controls.Add(btnApply);

            txtLog = new TextBox();
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Vertical;
            txtLog.BackColor = Color.FromArgb(19, 22, 29);
            txtLog.ForeColor = Color.FromArgb(209, 213, 219);
            txtLog.BorderStyle = BorderStyle.FixedSingle;
            txtLog.Font = new Font("Consolas", 8.5f);
            txtLog.Location = new Point(20, 320);
            txtLog.Width = 568;
            txtLog.Height = 120;
            Controls.Add(txtLog);
        }

        private string DetectServerFolder()
        {
            string cur = Environment.CurrentDirectory;
            if (File.Exists(Path.Combine(cur, "server.ts"))) return cur;
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            if (File.Exists(Path.Combine(exeDir, "server.ts"))) return exeDir;
            string parent = Directory.GetParent(exeDir) != null ? Directory.GetParent(exeDir).FullName : exeDir;
            if (File.Exists(Path.Combine(parent, "server.ts"))) return parent;
            return cur;
        }

        private void Log(string line)
        {
            txtLog.AppendText(line + Environment.NewLine);
            Application.DoEvents();
        }

        private void RunConfiguration()
        {
            btnApply.Enabled = false;
            txtLog.Clear();
            try
            {
                string dir = txtFolder.Text.Trim();
                string port = string.IsNullOrWhiteSpace(txtPort.Text) ? "3000" : txtPort.Text.Trim();
                if (!File.Exists(Path.Combine(dir, "server.ts")))
                {
                    Log("ERRO: server.ts nao encontrado em: " + dir);
                    return;
                }

                string nodeExe = @"C:\\Program Files\\nodejs\\node.exe";
                if (!File.Exists(nodeExe))
                {
                    Log("Instalando Node.js 22 LTS...");
                    string arch = Environment.Is64BitOperatingSystem ? "x64" : "x86";
                    string psDl = "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " +
                        "$msi = Join-Path $env:TEMP 'nodejs-v22-lts.msi'; " +
                        "Invoke-WebRequest -Uri 'https://nodejs.org/dist/v22.14.0/node-v22.14.0-" + arch + ".msi' -OutFile $msi -UseBasicParsing; " +
                        "Start-Process msiexec.exe -ArgumentList ('/i \\"' + $msi + '\\" /qn /norestart') -Wait | Out-Null; " +
                        "Remove-Item $msi -Force -ErrorAction SilentlyContinue";
                    string encDl = Convert.ToBase64String(Encoding.Unicode.GetBytes(psDl));
                    RunProcess("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -EncodedCommand " + encDl, dir);
                }

                string envPath = Path.Combine(dir, ".env");
                if (!File.Exists(envPath))
                {
                    byte[] raw = new byte[32];
                    using (RandomNumberGenerator rng = RandomNumberGenerator.Create())
                    {
                        rng.GetBytes(raw);
                    }
                    StringBuilder sb = new StringBuilder();
                    foreach (byte b in raw) sb.Append(b.ToString("x2"));
                    File.WriteAllText(envPath, "PORT=" + port + Environment.NewLine + "VDESK_TOKEN_SECRET=" + sb.ToString() + Environment.NewLine, Encoding.UTF8);
                    Log(".env criado com chave de sessao segura.");
                }

                if (chkFirewall.Checked)
                {
                    Log("Liberando portas no Firewall do Windows...");
                    RunProcess("netsh.exe", "advfirewall firewall delete rule name=\\"vDesk Server TCP\\"", dir);
                    RunProcess("netsh.exe", "advfirewall firewall delete rule name=\\"vDesk LAN UDP\\"", dir);
                    RunProcess("netsh.exe", "advfirewall firewall add rule name=\\"vDesk Server TCP\\" dir=in action=allow protocol=TCP localport=" + port, dir);
                    RunProcess("netsh.exe", "advfirewall firewall add rule name=\\"vDesk LAN UDP\\" dir=in action=allow protocol=UDP localport=41234", dir);
                }

                string npmCmd = File.Exists(@"C:\\Program Files\\nodejs\\npm.cmd") ? @"C:\\Program Files\\nodejs\\npm.cmd" : "npm.cmd";
                if (chkBuild.Checked)
                {
                    if (!Directory.Exists(Path.Combine(dir, "node_modules")))
                    {
                        Log("Instalando dependencias (npm install --legacy-peer-deps)...");
                        RunProcess("cmd.exe", "/c \\"" + npmCmd + "\\" install --legacy-peer-deps", dir);
                    }
                    Log("Compilando painel administrativo (npm run build)...");
                    RunProcess("cmd.exe", "/c \\"" + npmCmd + "\\" run build", dir);
                }

                if (chkAutoStart.Checked)
                {
                    string batPath = Path.Combine(dir, "start-vdesk-server.bat");
                    string tsxCli = Path.Combine(dir, "node_modules", "tsx", "dist", "cli.mjs");
                    string resolvedNode = File.Exists(nodeExe) ? nodeExe : "node.exe";
                    string batBody = "@echo off\\r\\nchcp 65001 >nul\\r\\ncd /d \\"" + dir + "\\"\\r\\nset NODE_ENV=production\\r\\n\\"" + resolvedNode + "\\" \\"" + tsxCli + "\\" server.ts\\r\\n";
                    File.WriteAllText(batPath, batBody, new UTF8Encoding(false));

                    string progDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "vDesk", "Servidor");
                    Directory.CreateDirectory(progDir);
                    string vbsClean = Path.Combine(progDir, "start-hidden.vbs");
                    File.WriteAllText(vbsClean, "CreateObject(\\"WScript.Shell\\").Run \\"\\"\\"" + batPath + "\\"\\"\\", 0, False", Encoding.Default);

                    string ps =
                        "$ErrorActionPreference = 'Continue';\\n" +
                        "$vbs = '" + vbsClean.Replace("'", "''") + "';\\n" +
                        "$trCmd = 'wscript.exe \\"' + $vbs + '\\"';\\n" +
                        "$trEsc = $trCmd.Replace('\\"', '\\\\\\"');\\n" +
                        "$taskOk = $false;\\n" +
                        "Start-Process schtasks.exe -ArgumentList '/End /TN \\"vDeskServidor\\"' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue | Out-Null;\\n" +
                        "$p1 = Start-Process schtasks.exe -ArgumentList ('/Create /TN \\"vDeskServidor\\" /TR \\"' + $trEsc + '\\" /SC ONSTART /RU SYSTEM /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden;\\n" +
                        "if ($p1.ExitCode -eq 0) { $taskOk = $true; Start-Process schtasks.exe -ArgumentList '/Run /TN \\"vDeskServidor\\"' -Wait -WindowStyle Hidden | Out-Null }\\n" +
                        "else {\\n" +
                        "  $p2 = Start-Process schtasks.exe -ArgumentList ('/Create /TN \\"vDeskServidor\\" /TR \\"' + $trEsc + '\\" /SC ONLOGON /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden;\\n" +
                        "  if ($p2.ExitCode -eq 0) { $taskOk = $true; Start-Process schtasks.exe -ArgumentList '/Run /TN \\"vDeskServidor\\"' -Wait -WindowStyle Hidden | Out-Null }\\n" +
                        "}\\n" +
                        "if (-not $taskOk) {\\n" +
                        "  try { New-Item -Path 'HKLM:\\\\SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run' -Force | Out-Null; Set-ItemProperty -Path 'HKLM:\\\\SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Run' -Name 'vDeskServidor' -Value $trCmd } catch {}\\n" +
                        "  Start-Process wscript.exe -ArgumentList ('\\"' + $vbs + '\\"')\\n" +
                        "}";

                    Log("Registrando e iniciando servico automatico...");
                    string encPs = Convert.ToBase64String(Encoding.Unicode.GetBytes(ps));
                    RunProcess("powershell.exe", "-NoProfile -ExecutionPolicy Bypass -EncodedCommand " + encPs, dir);
                }

                Log("Concluido! Painel disponivel em http://localhost:" + port);
                try
                {
                    IPHostEntry host = Dns.GetHostEntry(Dns.GetHostName());
                    foreach (IPAddress ip in host.AddressList)
                    {
                        if (ip.AddressFamily == AddressFamily.InterNetwork)
                        {
                            Log("Endereco na rede da empresa: http://" + ip.ToString() + ":" + port);
                        }
                    }
                }
                catch { }
                string nativeApp = Path.Combine(dir, "Executaveis", "vDesk-App.exe");
                if (File.Exists(nativeApp))
                {
                    Process.Start(nativeApp, "--install-shortcut");
                }
                else
                {
                    Process.Start("http://localhost:" + port);
                }
            }
            catch (Exception ex)
            {
                Log("ERRO: " + ex.Message);
            }
            finally
            {
                btnApply.Enabled = true;
            }
        }

        private void RunProcess(string file, string args, string workDir)
        {
            ProcessStartInfo psi = new ProcessStartInfo(file, args);
            psi.WorkingDirectory = workDir;
            psi.CreateNoWindow = true;
            psi.UseShellExecute = false;
            using (Process p = Process.Start(psi))
            {
                p.WaitForExit();
            }
        }

        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new ServerConfigForm());
        }
    }
}
`.trim();
}

const VDESK_ICO_PS_BODY = `
Add-Type -AssemblyName System.Drawing
function New-VDeskIconFile {
  param([string]$OutPath)
  $bmp = New-Object System.Drawing.Bitmap(256, 256)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias

  $sqRect = New-Object System.Drawing.Rectangle(8, 8, 240, 240)
  $sqGp = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = 96
  $sqGp.AddArc(8, 8, $d, $d, 180, 90)
  $sqGp.AddArc((248 - $d), 8, $d, $d, 270, 90)
  $sqGp.AddArc((248 - $d), (248 - $d), $d, $d, 0, 90)
  $sqGp.AddArc(8, (248 - $d), $d, $d, 90, 90)
  $sqGp.CloseFigure()

  $sqBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($sqRect, [System.Drawing.Color]::FromArgb(24, 28, 36), [System.Drawing.Color]::FromArgb(14, 17, 23), 45.0)
  $g.FillPath($sqBrush, $sqGp)
  $sqPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(39, 44, 55), 5.0)
  $g.DrawPath($sqPen, $sqGp)

  $ox = [float]18.0
  $oy = [float]18.0
  $s = [float](220.0 / 512.0)

  function P($px, $py) { return (New-Object System.Drawing.PointF([float]($ox + $px * $s), [float]($oy + $py * $s))) }
  function New-LeftRibbon {
    $gp = New-Object System.Drawing.Drawing2D.GraphicsPath([System.Drawing.Drawing2D.FillMode]::Alternate)
    $gp.StartFigure()
    $gp.AddBezier((P 36 256), (P 102 344), (P 178 382), (P 256 382))
    $gp.AddBezier((P 256 382), (P 324 382), (P 368 328), (P 368 256))
    $gp.AddBezier((P 368 256), (P 368 188), (P 320 144), (P 256 144))
    $gp.AddLine((P 256 144), (P 222 164))
    $gp.AddBezier((P 222 164), (P 162 168), (P 96 196), (P 36 256))
    $gp.CloseFigure()
    $gp.StartFigure()
    $gp.AddBezier((P 96 256), (P 142 302), (P 198 326), (P 256 326))
    $gp.AddArc([float]($ox + 186 * $s), [float]($oy + 186 * $s), [float](140 * $s), [float](140 * $s), [float]90, [float]-180)
    $gp.AddBezier((P 256 186), (P 202 186), (P 146 210), (P 96 256))
    $gp.CloseFigure()
    return $gp
  }

  $leftRib = New-LeftRibbon
  $rightRib = New-LeftRibbon
  $rotMat = New-Object System.Drawing.Drawing2D.Matrix
  $rotMat.RotateAt([float]180, (New-Object System.Drawing.PointF([float]128, [float]128)))
  $rightRib.Transform($rotMat)

  $gradRect = New-Object System.Drawing.RectangleF($ox, $oy, [float]220.0, [float]220.0)
  $ribABrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($gradRect, [System.Drawing.Color]::FromArgb(11, 114, 62), [System.Drawing.Color]::FromArgb(43, 227, 122), 36.0)
  $ribBBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($gradRect, [System.Drawing.Color]::FromArgb(53, 240, 135), [System.Drawing.Color]::FromArgb(12, 130, 68), 36.0)

  $g.FillPath($ribABrush, $leftRib)

  $stTop = $g.Save()
  $g.SetClip((New-Object System.Drawing.RectangleF(0, 0, 256, 128)))
  $shPen1 = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(135, 1, 14, 7), 7.0)
  $shPen1.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $g.DrawPath($shPen1, $rightRib)
  $g.Restore($stTop)

  $g.FillPath($ribBBrush, $rightRib)

  $stBot = $g.Save()
  $g.SetClip((New-Object System.Drawing.RectangleF(0, 128, 256, 128)))
  $g.DrawPath($shPen1, $leftRib)
  $g.FillPath($ribABrush, $leftRib)
  $g.Restore($stBot)

  $bGlow1 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(42, 28, 255, 137))
  $bGlow2 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(110, 52, 211, 153))
  $bCore = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(240, 255, 247))
  $g.FillEllipse($bGlow1, 100, 100, 56, 56)
  $g.FillEllipse($bGlow2, 116, 116, 24, 24)
  $g.FillEllipse($bCore, 122, 122, 12, 12)

  $msPng = New-Object System.IO.MemoryStream
  $bmp.Save($msPng, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngBytes = $msPng.ToArray()
  $msPng.Dispose(); $bGlow1.Dispose(); $bGlow2.Dispose(); $bCore.Dispose()
  $shPen1.Dispose(); $ribABrush.Dispose(); $ribBBrush.Dispose(); $rotMat.Dispose()
  $leftRib.Dispose(); $rightRib.Dispose(); $sqBrush.Dispose(); $sqPen.Dispose(); $sqGp.Dispose(); $g.Dispose(); $bmp.Dispose()

  $fsIco = [IO.File]::OpenWrite($OutPath)
  $bw = New-Object System.IO.BinaryWriter($fsIco)
  $bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]1)
  $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0); $bw.Write([byte]0)
  $bw.Write([UInt16]1); $bw.Write([UInt16]32)
  $bw.Write([UInt32]$pngBytes.Length); $bw.Write([UInt32]22)
  $bw.Write($pngBytes)
  $bw.Dispose(); $fsIco.Dispose()
}
`.trim();

export function buildWindowsExeGeneratorBat(params: {
  wsUrl: string;
  panelUrl?: string;
  groupName: string;
  agentBundleJs: string;
  enrollmentKey?: string;
}): string {
  const winDir = path.resolve(process.cwd(), 'agent', 'windows');
  const readWin = (file: string) => {
    const p = path.join(winDir, file);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
  };

  const panelUrl =
    params.panelUrl ||
    params.wsUrl.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:').replace(/\/ws\/agent\/?$/i, '');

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

  const manifestXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`;

  const payload = {
    'vdesk.agent.config.json': JSON.stringify(agentConfig, null, 2),
    'vdesk-agent.cjs': params.agentBundleJs,
    'screen-capture.ps1': readWin('screen-capture.ps1'),
    'input-bridge.ps1': readWin('input-bridge.ps1'),
    'lock-screen.ps1': readWin('lock-screen.ps1'),
    'vdesk.desktop.config.json': JSON.stringify({ serverUrl: panelUrl }, null, 2),
    'StationSetup.cs': getStationCSharpSource(),
    'VDeskDesktop.cs': getPanelDesktopCSharpSource(),
    'PanelSetup.cs': getPanelInstallerCSharpSource(),
    'ServerConfigurator.cs': getServerConfiguratorCSharpSource(3000),
    'app.manifest': manifestXml,
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const wrappedLines = payloadB64.match(/.{1,120}/g) || [];

  const psCompileScript = `
$ErrorActionPreference = "Stop"
${VDESK_ICO_PS_BODY}

$outDir = Join-Path ([Environment]::GetFolderPath("Desktop")) "vDesk-Executaveis"
$workDir = Join-Path $env:TEMP "vDeskExeBuild"
if (Test-Path $workDir) { Remove-Item $workDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
New-Item -ItemType Directory -Force -Path $workDir | Out-Null

$raw = Get-Content -LiteralPath $env:VDESK_GEN_PATH -Raw
$m = [regex]::Match($raw, "::VDESK_EXE_PAYLOAD_START\\r?\\n([\\s\\S]*?)\\r?\\n::VDESK_EXE_PAYLOAD_END")
if (-not $m.Success) { throw "Payload ausente." }
$b64 = ($m.Groups[1].Value -replace "\\s+", "")
$files = ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))) | ConvertFrom-Json
foreach ($prop in $files.PSObject.Properties) {
  $dest = Join-Path $workDir $prop.Name
  [IO.File]::WriteAllText($dest, [string]$prop.Value, (New-Object System.Text.UTF8Encoding($false)))
}

$icoPath = Join-Path $workDir "vdesk.ico"
New-VDeskIconFile -OutPath $icoPath

$csc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"
if (-not (Test-Path $csc)) { $csc = "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe" }
if (-not (Test-Path $csc)) { throw "Compilador .NET Framework (csc.exe) nao encontrado neste Windows." }

$stationExe = Join-Path $outDir "vDesk-Estacao.exe"
$panelExe = Join-Path $outDir "vDesk-App.exe"
$panelInstallerExe = Join-Path $outDir "Instalar-vDesk-App.exe"
$serverExe = Join-Path $outDir "vDesk-Servidor.exe"

& $csc /nologo /target:winexe "/out:$stationExe" "/win32icon:$icoPath" "/win32manifest:$workDir\\app.manifest" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/resource:$icoPath,vdesk.ico" "/resource:$workDir\\vdesk.agent.config.json,vdesk.agent.config.json" "/resource:$workDir\\vdesk-agent.cjs,vdesk-agent.cjs" "/resource:$workDir\\screen-capture.ps1,screen-capture.ps1" "/resource:$workDir\\input-bridge.ps1,input-bridge.ps1" "/resource:$workDir\\lock-screen.ps1,lock-screen.ps1" "$workDir\\StationSetup.cs"
if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar vDesk-Estacao.exe" }

& $csc /nologo /target:winexe "/out:$panelExe" "/win32icon:$icoPath" /reference:System.dll /reference:System.Core.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll "/resource:$icoPath,vdesk.ico" "/resource:$workDir\\vdesk.desktop.config.json,vdesk.desktop.config.json" "$workDir\\VDeskDesktop.cs"
if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar vDesk-App.exe" }

& $csc /nologo /target:winexe "/out:$panelInstallerExe" "/win32icon:$icoPath" /reference:System.dll /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "/resource:$panelExe,vDesk-App.exe" "/resource:$icoPath,vdesk.ico" "/resource:$workDir\\vdesk.desktop.config.json,vdesk.desktop.config.json" "$workDir\\PanelSetup.cs"
if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar Instalar-vDesk-App.exe" }

& $csc /nologo /target:winexe "/out:$serverExe" "/win32icon:$icoPath" "/win32manifest:$workDir\\app.manifest" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll "$workDir\\ServerConfigurator.cs"
if ($LASTEXITCODE -ne 0) { throw "Falha ao compilar vDesk-Servidor.exe" }

Remove-Item $workDir -Recurse -Force
Write-Host ""
Write-Host "Executaveis gerados com sucesso em: $outDir" -ForegroundColor Green
Write-Host " - vDesk-Estacao.exe (instalar nos computadores normais)"
Write-Host " - Instalar-vDesk-App.exe (instalador completo do App para TI)"
Write-Host " - vDesk-App.exe (versao portatil direta do App para TI)"
Write-Host " - vDesk-Servidor.exe (configurar direto no servidor)"
Start-Process explorer.exe $outDir
`.trim();

  const encodedPs = Buffer.from(psCompileScript, 'utf16le').toString('base64');

  return [
    '@echo off',
    'title Gerador de Executaveis .EXE vDesk',
    'setlocal',
    'set "VDESK_GEN_PATH=%~f0"',
    'echo Gerando executaveis nativos .EXE (Estacao + Servidor) com icone vDesk...',
    `powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${encodedPs}`,
    'if errorlevel 1 (',
    '  echo.',
    '  echo Erro ao gerar executaveis.',
    '  pause',
    '  exit /b 1',
    ')',
    'echo.',
    'pause',
    'exit /b 0',
    '::VDESK_EXE_PAYLOAD_START',
    ...wrappedLines,
    '::VDESK_EXE_PAYLOAD_END',
    '',
  ].join('\r\n');
}

const VDESK_ICO_PS = `${VDESK_ICO_PS_BODY}\nNew-VDeskIconFile -OutPath $args[0]`;

function findWindowsCsc(): string | null {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function runExecFile(file: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr || stdout || err.message));
        return;
      }
      resolve();
    });
  });
}

export async function compileWindowsExeOnServer(params: {
  kind: 'station' | 'server' | 'panel' | 'panel-installer';
  wsUrl?: string;
  panelUrl?: string;
  groupName?: string;
  agentBundleJs?: string;
  enrollmentKey?: string;
  defaultPort?: number;
}): Promise<Buffer> {
  if (process.platform !== 'win32') {
    throw new Error('Compilação direta de .EXE disponível apenas quando hospedado em servidor Windows.');
  }

  const csc = findWindowsCsc();
  if (!csc) {
    throw new Error('Compilador .NET Framework (csc.exe) não encontrado neste Windows Server.');
  }

  const workDir = path.join(os.tmpdir(), `vdesk-exe-${crypto.randomUUID()}`);
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const icoPath = path.join(workDir, 'vdesk.ico');
    const icoScriptPath = path.join(workDir, 'make-ico.ps1');
    fs.writeFileSync(icoScriptPath, VDESK_ICO_PS, 'utf8');
    await runExecFile('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      icoScriptPath,
      icoPath,
    ]);

    const manifestPath = path.join(workDir, 'app.manifest');
    fs.writeFileSync(
      manifestPath,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="requireAdministrator" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
</assembly>`,
      'utf8'
    );

    if (params.kind === 'station') {
      const winDir = path.resolve(process.cwd(), 'agent', 'windows');
      const cfgPath = path.join(workDir, 'vdesk.agent.config.json');
      const agentPath = path.join(workDir, 'vdesk-agent.cjs');
      const capPath = path.join(workDir, 'screen-capture.ps1');
      const inpPath = path.join(workDir, 'input-bridge.ps1');
      const lockPath = path.join(workDir, 'lock-screen.ps1');
      const csPath = path.join(workDir, 'StationSetup.cs');
      const outExe = path.join(workDir, 'vDesk-Estacao.exe');

      if (!params.wsUrl) {
        throw new Error('URL WebSocket do servidor não informada para compilar vDesk-Estacao.exe.');
      }
      const stationCfg: Record<string, unknown> = {
        serverUrl: params.wsUrl,
        groupName: params.groupName || 'Matriz — Administrativo',
        thumbnailIntervalMs: 10000,
      };
      if (params.enrollmentKey) {
        stationCfg.enrollmentKey = params.enrollmentKey;
      }
      const failoverCfg = getFailoverConfig();
      if (failoverCfg.backupServerUrls.length > 0) {
        stationCfg.backupServerUrls = failoverCfg.backupServerUrls;
        stationCfg.failoverDelayMs = failoverCfg.failoverDelayMs;
        stationCfg.primaryDwellMs = failoverCfg.primaryDwellMs;
      }
      fs.writeFileSync(cfgPath, JSON.stringify(stationCfg, null, 2), 'utf8');
      fs.writeFileSync(agentPath, params.agentBundleJs || '', 'utf8');
      fs.copyFileSync(path.join(winDir, 'screen-capture.ps1'), capPath);
      fs.copyFileSync(path.join(winDir, 'input-bridge.ps1'), inpPath);
      fs.copyFileSync(path.join(winDir, 'lock-screen.ps1'), lockPath);
      fs.writeFileSync(csPath, getStationCSharpSource(), 'utf8');

      await runExecFile(csc, [
        '/nologo',
        '/target:winexe',
        `/out:${outExe}`,
        `/win32icon:${icoPath}`,
        `/win32manifest:${manifestPath}`,
        '/reference:System.Windows.Forms.dll',
        '/reference:System.Drawing.dll',
        `/resource:${icoPath},vdesk.ico`,
        `/resource:${cfgPath},vdesk.agent.config.json`,
        `/resource:${agentPath},vdesk-agent.cjs`,
        `/resource:${capPath},screen-capture.ps1`,
        `/resource:${inpPath},input-bridge.ps1`,
        `/resource:${lockPath},lock-screen.ps1`,
        csPath,
      ]);

      return fs.readFileSync(outExe);
    } else if (params.kind === 'panel' || params.kind === 'panel-installer') {
      const cfgPath = path.join(workDir, 'vdesk.desktop.config.json');
      const csPath = path.join(workDir, 'VDeskDesktop.cs');
      const panelExe = path.join(workDir, 'vDesk-App.exe');
      if (!params.panelUrl) {
        throw new Error('URL pública do painel não informada para compilar vDesk-App.exe.');
      }
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ serverUrl: params.panelUrl }, null, 2),
        'utf8'
      );
      fs.writeFileSync(csPath, getPanelDesktopCSharpSource(), 'utf8');

      await runExecFile(csc, [
        '/nologo',
        '/target:winexe',
        `/out:${panelExe}`,
        `/win32icon:${icoPath}`,
        '/reference:System.dll',
        '/reference:System.Core.dll',
        '/reference:System.Windows.Forms.dll',
        '/reference:System.Drawing.dll',
        '/reference:System.Web.Extensions.dll',
        `/resource:${icoPath},vdesk.ico`,
        `/resource:${cfgPath},vdesk.desktop.config.json`,
        csPath,
      ]);

      if (params.kind === 'panel') {
        return fs.readFileSync(panelExe);
      }

      const setupCsPath = path.join(workDir, 'PanelSetup.cs');
      const installerExe = path.join(workDir, 'Instalar-vDesk-App.exe');
      fs.writeFileSync(setupCsPath, getPanelInstallerCSharpSource(), 'utf8');

      await runExecFile(csc, [
        '/nologo',
        '/target:winexe',
        `/out:${installerExe}`,
        `/win32icon:${icoPath}`,
        '/reference:System.dll',
        '/reference:System.Windows.Forms.dll',
        '/reference:System.Drawing.dll',
        `/resource:${panelExe},vDesk-App.exe`,
        `/resource:${icoPath},vdesk.ico`,
        `/resource:${cfgPath},vdesk.desktop.config.json`,
        setupCsPath,
      ]);

      return fs.readFileSync(installerExe);
    } else {
      const csPath = path.join(workDir, 'ServerConfigurator.cs');
      const outExe = path.join(workDir, 'vDesk-Servidor.exe');
      fs.writeFileSync(csPath, getServerConfiguratorCSharpSource(params.defaultPort || 3000), 'utf8');

      await runExecFile(csc, [
        '/nologo',
        '/target:winexe',
        `/out:${outExe}`,
        `/win32icon:${icoPath}`,
        `/win32manifest:${manifestPath}`,
        '/reference:System.Windows.Forms.dll',
        '/reference:System.Drawing.dll',
        csPath,
      ]);

      return fs.readFileSync(outExe);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}
