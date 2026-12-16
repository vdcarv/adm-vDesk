param(
  [switch]$Daemon,
  [string]$Action = "",
  [double]$NormX = 0,
  [double]$NormY = 0,
  [int]$MonitorIndex = 0,
  [int]$DeltaY = 0,
  [string]$Button = "left",
  [string]$Key = "",
  [string]$Text = ""
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class VDeskInput {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  public static extern int GetSystemMetrics(int nIndex);

  [DllImport("user32.dll")]
  public static extern bool SetCursorPos(int X, int Y);

  [DllImport("user32.dll")]
  public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, int dwExtraInfo);

  [DllImport("user32.dll")]
  public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [DllImport("user32.dll")]
  public static extern bool LockWorkStation();

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg; public ushort wParamL; public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  public static void SendMouse(int px, int py, uint extraFlags, int mouseData) {
    SetCursorPos(px, py);
    int vLeft = GetSystemMetrics(76);
    int vTop = GetSystemMetrics(77);
    int vW = GetSystemMetrics(78);
    int vH = GetSystemMetrics(79);
    if (vW <= 0 || vH <= 0) {
      vLeft = 0; vTop = 0;
      vW = Math.Max(640, GetSystemMetrics(0));
      vH = Math.Max(480, GetSystemMetrics(1));
    }
    int dx = (int)Math.Round(((px - vLeft) + 0.5) * 65536.0 / vW);
    int dy = (int)Math.Round(((py - vTop) + 0.5) * 65536.0 / vH);
    if (dx < 0) dx = 0; else if (dx > 65535) dx = 65535;
    if (dy < 0) dy = 0; else if (dy > 65535) dy = 65535;

    int count = extraFlags != 0 ? 2 : 1;
    INPUT[] inputs = new INPUT[count];
    inputs[0].type = 0;
    inputs[0].U.mi.dx = dx;
    inputs[0].U.mi.dy = dy;
    inputs[0].U.mi.dwFlags = 0x0001 | 0x8000 | 0x4000;
    if (extraFlags != 0) {
      inputs[1].type = 0;
      inputs[1].U.mi.dx = dx;
      inputs[1].U.mi.dy = dy;
      inputs[1].U.mi.mouseData = unchecked((uint)mouseData);
      inputs[1].U.mi.dwFlags = extraFlags | 0x8000 | 0x4000;
    }
    SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendUnicodeText(string text) {
    if (string.IsNullOrEmpty(text)) return;
    INPUT[] inputs = new INPUT[text.Length * 2];
    int idx = 0;
    for (int i = 0; i < text.Length; i++) {
      ushort ch = (ushort)text[i];
      inputs[idx].type = 1;
      inputs[idx].U.ki.wVk = 0;
      inputs[idx].U.ki.wScan = ch;
      inputs[idx].U.ki.dwFlags = 0x0004;
      idx++;
      inputs[idx].type = 1;
      inputs[idx].U.ki.wVk = 0;
      inputs[idx].U.ki.wScan = ch;
      inputs[idx].U.ki.dwFlags = 0x0004 | 0x0002;
      idx++;
    }
    SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendCombo(byte[] modifiers, byte key) {
    foreach (byte m in modifiers) {
      keybd_event(m, 0, 0, UIntPtr.Zero);
    }
    if (key != 0) {
      keybd_event(key, 0, 0, UIntPtr.Zero);
      keybd_event(key, 0, 2, UIntPtr.Zero);
    }
    for (int i = modifiers.Length - 1; i >= 0; i--) {
      keybd_event(modifiers[i], 0, 2, UIntPtr.Zero);
    }
  }
}
"@

try { [VDeskInput]::SetProcessDPIAware() | Out-Null } catch {}
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-VDeskEvent {
  param(
    [string]$EvAction,
    [double]$EvNormX,
    [double]$EvNormY,
    [int]$EvMonitorIndex,
    [int]$EvDeltaY,
    [string]$EvButton,
    [string]$EvKey,
    [string]$EvText
  )

  $screens = @([System.Windows.Forms.Screen]::AllScreens | Sort-Object @{Expression={if ($_.Primary) {0} else {1}}}, @{Expression={$_.Bounds.X}}, @{Expression={$_.Bounds.Y}}, DeviceName)
  if ($EvMonitorIndex -lt 0 -or $EvMonitorIndex -ge $screens.Length) {
    $EvMonitorIndex = 0
  }
  $bounds = $screens[$EvMonitorIndex].Bounds
  $absX = [int]($bounds.X + ($EvNormX * [Math]::Max(0, $bounds.Width - 1)))
  $absY = [int]($bounds.Y + ($EvNormY * [Math]::Max(0, $bounds.Height - 1)))

  switch ($EvAction) {
    "mousemove" {
      [VDeskInput]::SendMouse($absX, $absY, 0, 0)
    }
    "mousedown" {
      if ($EvButton -eq "right") { [VDeskInput]::SendMouse($absX, $absY, 0x0008, 0) }
      elseif ($EvButton -eq "middle") { [VDeskInput]::SendMouse($absX, $absY, 0x0020, 0) }
      else { [VDeskInput]::SendMouse($absX, $absY, 0x0002, 0) }
    }
    "mouseup" {
      if ($EvButton -eq "right") { [VDeskInput]::SendMouse($absX, $absY, 0x0010, 0) }
      elseif ($EvButton -eq "middle") { [VDeskInput]::SendMouse($absX, $absY, 0x0040, 0) }
      else { [VDeskInput]::SendMouse($absX, $absY, 0x0004, 0) }
    }
    "wheel" {
      $wheelAmount = if ($EvDeltaY -gt 0) { -120 } else { 120 }
      [VDeskInput]::SendMouse($absX, $absY, 0x0800, $wheelAmount)
    }
    "unicode" {
      if ($EvText) {
        try {
          $txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EvText))
          [VDeskInput]::SendUnicodeText($txt)
        } catch {}
      }
    }
    "key" {
      if ($EvKey) {
        try { [System.Windows.Forms.SendKeys]::SendWait($EvKey) } catch {}
      }
    }
    "win_key" {
      [VDeskInput]::SendCombo(@(), 0x5B)
    }
    "win_r" {
      [VDeskInput]::SendCombo(@(0x5B), 0x52)
    }
    "win_d" {
      [VDeskInput]::SendCombo(@(0x5B), 0x44)
    }
    "win_e" {
      [VDeskInput]::SendCombo(@(0x5B), 0x45)
    }
    "alt_tab" {
      [VDeskInput]::SendCombo(@(0x12), 0x09)
    }
    "alt_f4" {
      [VDeskInput]::SendCombo(@(0x12), 0x73)
    }
    "task_mgr" {
      [VDeskInput]::SendCombo(@(0x11, 0x10), 0x1B)
    }
    "print_screen" {
      [VDeskInput]::SendCombo(@(), 0x2C)
    }
    "win_l" {
      [VDeskInput]::LockWorkStation() | Out-Null
    }
    "ctrl_alt_del" {
      Start-Process "taskmgr.exe"
    }
    "clipboard" {
      if ($null -ne $EvText) {
        try { [System.Windows.Forms.Clipboard]::SetText($EvText) } catch {}
      }
    }
    "clipboard_get" {
      try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
          $clipText = [System.Windows.Forms.Clipboard]::GetText()
          $out = @{ type = "clipboard"; text = $clipText } | ConvertTo-Json -Compress
          [Console]::Out.WriteLine($out)
          [Console]::Out.Flush()
        } else {
          [Console]::Out.WriteLine('{"type":"clipboard","text":""}')
          [Console]::Out.Flush()
        }
      } catch {
        [Console]::Out.WriteLine('{"type":"clipboard","text":""}')
        [Console]::Out.Flush()
      }
    }
    "launch_app" {
      switch ($EvText) {
        "browser" { Start-Process "https://www.google.com" }
        "explorer" { Start-Process "explorer.exe" }
        "terminal" { Start-Process "powershell.exe" }
        "taskmgr" { Start-Process "taskmgr.exe" }
        "settings" { Start-Process "ms-settings:" }
        default {
          if ($EvText) { Start-Process $EvText }
        }
      }
    }
  }
}

if ($Daemon) {
  [Console]::Out.WriteLine("RDY")
  [Console]::Out.Flush()
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
      $ev = $line | ConvertFrom-Json
      $evAction = [string]$ev.action
      $evX = if ($null -ne $ev.x) { [double]$ev.x } else { 0 }
      $evY = if ($null -ne $ev.y) { [double]$ev.y } else { 0 }
      $evMon = if ($null -ne $ev.monitorIndex) { [int]$ev.monitorIndex } else { 0 }
      $evDelta = if ($null -ne $ev.deltaY) { [int]$ev.deltaY } else { 0 }
      $evBtn = if ($ev.button) { [string]$ev.button } else { "left" }
      $evKey = if ($ev.key) { [string]$ev.key } else { "" }
      $evText = if ($null -ne $ev.text) { [string]$ev.text } else { "" }
      Invoke-VDeskEvent `
        -EvAction $evAction `
        -EvNormX $evX `
        -EvNormY $evY `
        -EvMonitorIndex $evMon `
        -EvDeltaY $evDelta `
        -EvButton $evBtn `
        -EvKey $evKey `
        -EvText $evText
    } catch {
      # Keep daemon alive on malformed line
    }
  }
} else {
  Invoke-VDeskEvent `
    -EvAction $Action `
    -EvNormX $NormX `
    -EvNormY $NormY `
    -EvMonitorIndex $MonitorIndex `
    -EvDeltaY $DeltaY `
    -EvButton $Button `
    -EvKey $Key `
    -EvText $Text
}
