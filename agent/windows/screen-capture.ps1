param(
  [switch]$Daemon,
  [int]$MonitorIndex = 0,
  [double]$Scale = 0.75,
  [int]$Quality = 76
)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Drawing;
using System.Runtime.InteropServices;

public class VDeskScreenNative {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();

  [DllImport("user32.dll")]
  public static extern IntPtr GetDesktopWindow();

  [DllImport("user32.dll")]
  public static extern IntPtr GetWindowDC(IntPtr hWnd);

  [DllImport("user32.dll")]
  public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

  [DllImport("gdi32.dll")]
  public static extern bool BitBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight, IntPtr hdcSrc, int nXSrc, int nYSrc, int dwRop);

  public static void CopyRectFallback(Bitmap bmp, int srcX, int srcY, int w, int h) {
    IntPtr desk = GetDesktopWindow();
    IntPtr srcDc = GetWindowDC(desk);
    using (Graphics g = Graphics.FromImage(bmp)) {
      IntPtr destDc = g.GetHdc();
      bool ok = BitBlt(destDc, 0, 0, w, h, srcDc, srcX, srcY, 0x00CC0020 | 0x40000000);
      if (!ok) BitBlt(destDc, 0, 0, w, h, srcDc, srcX, srcY, 0x00CC0020);
      g.ReleaseHdc(destDc);
    }
    ReleaseDC(desk, srcDc);
  }
}
"@

try { [VDeskScreenNative]::SetProcessDPIAware() | Out-Null } catch {}

[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$jpegCodec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1

function Capture-FrameBase64 {
  param(
    [int]$MonIdx,
    [double]$Sc,
    [int]$Qual
  )

  $screens = @([System.Windows.Forms.Screen]::AllScreens | Sort-Object @{Expression={if ($_.Primary) {0} else {1}}}, @{Expression={$_.Bounds.X}}, @{Expression={$_.Bounds.Y}}, DeviceName)
  if ($MonIdx -lt 0 -or $MonIdx -ge $screens.Length) {
    $MonIdx = 0
  }
  $screen = $screens[$MonIdx]
  $bounds = $screen.Bounds

  $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $copied = $false
  try {
    $graphics = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      $graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
      $copied = $true
    } finally {
      $graphics.Dispose()
    }
  } catch {
    $copied = $false
  }

  if (-not $copied) {
    [VDeskScreenNative]::CopyRectFallback($bmp, $bounds.X, $bounds.Y, $bounds.Width, $bounds.Height)
  }

  # Draw visible mouse cursor on captured frame
  try {
    $curPos = [System.Windows.Forms.Cursor]::Position
    $relX = $curPos.X - $bounds.X
    $relY = $curPos.Y - $bounds.Y
    if ($relX -ge 0 -and $relY -ge 0 -and $relX -lt $bounds.Width -and $relY -lt $bounds.Height) {
      $gCur = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $cur = [System.Windows.Forms.Cursors]::Default
        $cur.Draw($gCur, (New-Object System.Drawing.Rectangle($relX, $relY, 24, 24)))
      } finally {
        $gCur.Dispose()
      }
    }
  } catch {}

  $targetW = [Math]::Max(320, [int]($bounds.Width * $Sc))
  $targetH = [Math]::Max(180, [int]($bounds.Height * $Sc))

  $scaled = New-Object System.Drawing.Bitmap($targetW, $targetH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $gScaled = [System.Drawing.Graphics]::FromImage($scaled)
  $gScaled.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
  $gScaled.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighSpeed
  $gScaled.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighSpeed
  $gScaled.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::None
  $gScaled.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::Bilinear
  $gScaled.DrawImage($bmp, 0, 0, $targetW, $targetH)

  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$Qual)

  $ms = New-Object System.IO.MemoryStream
  $scaled.Save($ms, $jpegCodec, $encParams)
  $base64 = [Convert]::ToBase64String($ms.ToArray())

  $ms.Dispose()
  $gScaled.Dispose()
  $scaled.Dispose()
  $bmp.Dispose()

  return "$($targetW)x$($targetH):$base64"
}

if ($Daemon) {
  [Console]::Out.WriteLine("READY")
  [Console]::Out.Flush()
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $parts = $line.Trim().Split(' ')
    $m = if ($parts.Length -ge 1) { [int]$parts[0] } else { 0 }
    $s = if ($parts.Length -ge 2) { [double]::Parse($parts[1], [System.Globalization.CultureInfo]::InvariantCulture) } else { 0.65 }
    $q = if ($parts.Length -ge 3) { [int]$parts[2] } else { 68 }
    try {
      $res = Capture-FrameBase64 -MonIdx $m -Sc $s -Qual $q
      [Console]::Out.WriteLine("OK:" + $res)
      [Console]::Out.Flush()
    } catch {
      [Console]::Out.WriteLine("ERR:" + $_.Exception.Message.Replace("`r", " ").Replace("`n", " "))
      [Console]::Out.Flush()
    }
  }
} else {
  Capture-FrameBase64 -MonIdx $MonitorIndex -Sc $Scale -Qual $Quality
}
