Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

[System.Windows.Forms.Application]::EnableVisualStyles()

$form = New-Object System.Windows.Forms.Form
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.WindowState = [System.Windows.Forms.FormWindowState]::Maximized
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(11, 13, 17)
$form.ShowInTaskbar = $false
$form.Cursor = [System.Windows.Forms.Cursors]::No

$panel = New-Object System.Windows.Forms.Panel
$panel.Width = 520
$panel.Height = 180
$panel.BackColor = [System.Drawing.Color]::FromArgb(19, 22, 29)

$accent = New-Object System.Windows.Forms.Panel
$accent.Dock = [System.Windows.Forms.DockStyle]::Top
$accent.Height = 6
$accent.BackColor = [System.Drawing.Color]::FromArgb(16, 185, 129)
$panel.Controls.Add($accent)

$title = New-Object System.Windows.Forms.Label
$title.Text = "Estação Bloqueada — vDesk"
$title.ForeColor = [System.Drawing.Color]::White
$title.Font = New-Object System.Drawing.Font("Segoe UI", 18, [System.Drawing.FontStyle]::Bold)
$title.AutoSize = $false
$title.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
$title.Dock = [System.Windows.Forms.DockStyle]::Top
$title.Height = 90
$panel.Controls.Add($title)

$sub = New-Object System.Windows.Forms.Label
$sub.Text = "Aguarde o desbloqueio pelo Administrador via vDesk."
$sub.ForeColor = [System.Drawing.Color]::FromArgb(156, 163, 175)
$sub.Font = New-Object System.Drawing.Font("Segoe UI", 11)
$sub.AutoSize = $false
$sub.TextAlign = [System.Drawing.ContentAlignment]::TopCenter
$sub.Dock = [System.Windows.Forms.DockStyle]::Fill
$panel.Controls.Add($sub)

$form.Add_Layout({
  $panel.Left = [int](($form.ClientSize.Width - $panel.Width) / 2)
  $panel.Top = [int](($form.ClientSize.Height - $panel.Height) / 2)
})

$form.Add_FormClosing({
  param($s, $e)
  $e.Cancel = $true
})

$form.Controls.Add($panel)
[System.Windows.Forms.Application]::Run($form)
