# Non-activating, click-through full-screen notification panel.
# Text is passed in a UTF-8 JSON file; this file stays ASCII for Windows PowerShell 5.1.
param(
  [Parameter(Mandatory = $true)][string]$InputFile,
  [string]$SignalFile = '',
  [string]$Result = '',
  [int]$OwnerPid = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class DshOverlayNative {
  [DllImport("user32.dll")]
  public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();
}

public class DshOverlayForm : Form {
  public string Headline = "DSH";
  public string BodyText = "";
  public string AccentHex = "#60A5FA";
  public int DurationMs = 6000;
  public string SignalFile = "";
  public int OwnerPid = 0;
  public float DpiScale = 1.0f;
  private Timer timer;
  private Stopwatch clock;

  public DshOverlayForm() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    TopMost = true;
    StartPosition = FormStartPosition.Manual;
    AutoScaleMode = AutoScaleMode.None;
    BackColor = Color.FromArgb(22, 27, 38);
    Opacity = 0.94;
    DoubleBuffered = true;
    SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
    timer = new Timer();
    timer.Interval = 100;
    timer.Tick += OnTick;
  }

  protected override bool ShowWithoutActivation { get { return true; } }

  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
      cp.ExStyle |= 0x00000080; // WS_EX_TOOLWINDOW
      cp.ExStyle |= 0x00000020; // WS_EX_TRANSPARENT
      cp.ExStyle |= 0x00080000; // WS_EX_LAYERED
      return cp;
    }
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0021) { m.Result = (IntPtr)3; return; } // WM_MOUSEACTIVATE -> MA_NOACTIVATE
    if (m.Msg == 0x0084) { m.Result = (IntPtr)(-1); return; } // WM_NCHITTEST -> HTTRANSPARENT
    base.WndProc(ref m);
  }

  private static GraphicsPath Rounded(Rectangle rect, int radius) {
    int d = Math.Max(2, radius * 2);
    GraphicsPath path = new GraphicsPath();
    path.AddArc(rect.Left, rect.Top, d, d, 180, 90);
    path.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
    path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
    path.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
    path.CloseFigure();
    return path;
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    using (GraphicsPath path = Rounded(new Rectangle(0, 0, Width, Height), (int)Math.Round(16 * DpiScale))) {
      Region = new Region(path);
    }
  }

  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    clock = Stopwatch.StartNew();
    timer.Start();
  }

  private void OnTick(object sender, EventArgs e) {
    if (clock == null) return;
    bool done = clock.ElapsedMilliseconds >= DurationMs;
    if (!done && SignalFile.Length > 0 && File.Exists(SignalFile)) done = true;
    if (!done && OwnerPid > 0) {
      try { Process.GetProcessById(OwnerPid); } catch { done = true; }
    }
    if (!done) return;
    timer.Stop();
    Close();
  }

  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    Graphics g = e.Graphics;
    g.SmoothingMode = SmoothingMode.AntiAlias;
    float scale = DpiScale;
    Color accent = Color.FromArgb(96, 165, 250);
    try { accent = ColorTranslator.FromHtml(AccentHex); } catch { }
    int bar = Math.Max(4, (int)Math.Round(5 * scale));
    int left = bar + (int)Math.Round(22 * scale);
    int top = (int)Math.Round(13 * scale);
    using (SolidBrush accentBrush = new SolidBrush(accent)) {
      g.FillRectangle(accentBrush, 0, 0, bar, Height);
    }
    using (Font titleFont = new Font("Microsoft YaHei UI", 14f * scale, FontStyle.Regular, GraphicsUnit.Pixel)) {
      Color titleColor = Color.FromArgb(190, 204, 224);
      Rectangle titleRect = new Rectangle(left, top, Width - left - (int)Math.Round(18 * scale), (int)Math.Round(22 * scale));
      TextRenderer.DrawText(g, Headline, titleFont, titleRect, titleColor,
        TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis | TextFormatFlags.VerticalCenter);
    }
    using (Font bodyFont = new Font("Microsoft YaHei UI", 21f * scale, FontStyle.Bold, GraphicsUnit.Pixel)) {
      Rectangle bodyRect = new Rectangle(left, top + (int)Math.Round(25 * scale),
        Width - left - (int)Math.Round(18 * scale), Height - top - (int)Math.Round(35 * scale));
      TextRenderer.DrawText(g, BodyText, bodyFont, bodyRect, Color.FromArgb(248, 250, 252),
        TextFormatFlags.WordBreak | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding);
    }
  }
}
'@

function Write-Result([string]$text) {
  if ([string]::IsNullOrEmpty($Result)) { return }
  try {
    [System.IO.File]::WriteAllText($Result, $text, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

try {
  $data = Get-Content -Raw -Encoding UTF8 -LiteralPath $InputFile | ConvertFrom-Json
  [void][DshOverlayNative]::SetProcessDPIAware()
  $scale = 1.0
  try {
    $desktop = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
    $scale = [double]$desktop.DpiX / 96.0
    $desktop.Dispose()
  } catch { }
  $width = [int][Math]::Round(400 * $scale)
  $height = [int][Math]::Round(92 * $scale)
  $margin = [int][Math]::Round(22 * $scale)
  $foreground = [DshOverlayNative]::GetForegroundWindow()
  $screen = if ($foreground -ne [IntPtr]::Zero) {
    [System.Windows.Forms.Screen]::FromHandle($foreground)
  } else {
    [System.Windows.Forms.Screen]::PrimaryScreen
  }
  $area = $screen.Bounds
  $corner = ([string]$data.corner).ToLowerInvariant()
  $x = if ($corner -eq 'top-left' -or $corner -eq 'bottom-left') { $area.Left + $margin } else { $area.Right - $width - $margin }
  $y = if ($corner -eq 'bottom-left' -or $corner -eq 'bottom-right') { $area.Bottom - $height - $margin } else { $area.Top + $margin }
  $form = New-Object DshOverlayForm
  $form.Text = 'DshToastOverlay'
  $form.Headline = [string]$data.title
  $form.BodyText = [string]$data.body
  $form.DurationMs = [int]$data.durationMs
  $form.SignalFile = $SignalFile
  $form.OwnerPid = $OwnerPid
  $form.DpiScale = [float]$scale
  $kind = ([string]$data.kind).ToLowerInvariant()
  $form.AccentHex = if ($kind -eq 'question') { '#FBBF24' } elseif ($kind -eq 'approval') { '#FB923C' } else { '#60A5FA' }
  $form.SetBounds($x, $y, $width, $height)
  [System.Windows.Forms.Application]::EnableVisualStyles()
  [System.Windows.Forms.Application]::Run($form)
  Write-Result 'overlay-closed'
  exit 0
} catch {
  Write-Result ('overlay-failed: ' + $_.Exception.Message)
  exit 1
}
