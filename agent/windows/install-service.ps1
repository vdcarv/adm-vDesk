param(
  [string]$ServerUrl = "",
  [string]$GroupName = "Matriz — Administrativo",
  [string]$EnrollmentKey = ""
)

$ErrorActionPreference = "Stop"
$InstallDir = "$env:ProgramData\vDesk\Estacao"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

Copy-Item -Path "$PSScriptRoot\..\*" -Destination $InstallDir -Recurse -Force

$ConfigMap = @{
  serverUrl = $ServerUrl
  groupName = $GroupName
  thumbnailIntervalMs = 10000
}
if (-not [string]::IsNullOrWhiteSpace($EnrollmentKey)) {
  $ConfigMap.enrollmentKey = $EnrollmentKey
}
$Config = $ConfigMap | ConvertTo-Json

Set-Content -Path "$InstallDir\vdesk.agent.config.json" -Value $Config -Encoding UTF8

try {
  Start-ScheduledTask -TaskName "vDeskEstacao" -ErrorAction SilentlyContinue | Out-Null
  Stop-ScheduledTask -TaskName "vDeskEstacao" -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName "vDeskEstacao" -Confirm:$false -ErrorAction SilentlyContinue
  schtasks.exe /Delete /TN "vDeskEstacao" /F 2>$null | Out-Null
} catch {}

try {
  Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'vdesk-*' } | Stop-Process -Force -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*vdesk-agent.cjs*" -or $_.CommandLine -like "*agent.cjs*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '*Acessa*' } | ForEach-Object {
    Stop-ScheduledTask -TaskName $_.TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $_.TaskName -Confirm:$false -ErrorAction SilentlyContinue
  }
  Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "vDeskEstacao" -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path "HKLM:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "vDeskEstacao" -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "AcessaLe*" -ErrorAction SilentlyContinue
} catch {}

$TaskName = "vDeskEstacao"
$NodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $NodeExe) { $NodeExe = "C:\Program Files\nodejs\node.exe" }

$q = [char]34
$AgentCjs = "$InstallDir\vdesk-agent.cjs"
$VbsPath = "$InstallDir\run-silent.vbs"
$VbsBody = "Set sh = CreateObject(${q}WScript.Shell${q})`r`nsh.CurrentDirectory = ${q}$InstallDir${q}`r`nsh.Run ${q}${q}${q}$NodeExe${q}${q} ${q}${q}$AgentCjs${q}${q}${q}, 0, False`r`n"
[IO.File]::WriteAllText($VbsPath, $VbsBody, [Text.Encoding]::Default)

$TrCmd = "wscript.exe `"$VbsPath`""
$TrEsc = $TrCmd.Replace('"', '\"')
$p1 = Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskEstacao" /TR "' + $TrEsc + '" /SC ONLOGON /RL HIGHEST /F') -Wait -PassThru -WindowStyle Hidden
if ($p1.ExitCode -ne 0) {
  Start-Process schtasks.exe -ArgumentList ('/Create /TN "vDeskEstacao" /TR "' + $TrEsc + '" /SC ONLOGON /F') -Wait -WindowStyle Hidden | Out-Null
}
Start-Process schtasks.exe -ArgumentList '/Run /TN "vDeskEstacao"' -Wait -WindowStyle Hidden | Out-Null

Write-Host "vDesk Estação instalado silenciosamente na sessão do usuário em $InstallDir."

