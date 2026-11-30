param(
  [Parameter(Mandatory=$true)][string]$Action,
  [Parameter(Mandatory=$true)][int]$ProcessId,
  [int]$DurationMs = 1500,
  [int]$MonitorIndex = 0,
  [int]$TargetDpi = 0,
  [int]$PollMs = 16
)

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class Win32Perf {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
    [DllImport("user32.dll")] public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr hWnd);

    public static IntPtr FindMainFormHwnd(int pid) {
        IntPtr best = IntPtr.Zero;
        long bestArea = -1;
        EnumWindows((h, l) => {
            uint wp = 0;
            GetWindowThreadProcessId(h, out wp);
            if (wp != (uint)pid) return true;
            if (!IsWindowVisible(h)) return true;
            RECT r;
            if (!GetWindowRect(h, out r)) return true;
            long area = (long)(r.Right - r.Left) * (long)(r.Bottom - r.Top);
            if (area > bestArea && (r.Right - r.Left) >= 400 && (r.Bottom - r.Top) >= 300) {
                bestArea = area;
                best = h;
            }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    public class ChildInfo {
        public long Hwnd;
        public string ClassName;
        public bool Visible;
        public int Left, Top, Right, Bottom, Width, Height;
        public int ClientLeft, ClientTop, ClientWidth, ClientHeight;
        public bool IsDirectChild;
    }

    public static List<ChildInfo> GetDirectChildren(IntPtr parent) {
        var list = new List<ChildInfo>();
        RECT pClient;
        POINT pOrigin = new POINT { X = 0, Y = 0 };
        GetClientRect(parent, out pClient);
        ClientToScreen(parent, ref pOrigin);

        EnumChildWindows(parent, (h, l) => {
            if (GetParent(h) != parent) return true;
            var sb = new StringBuilder(128);
            GetClassName(h, sb, sb.Capacity);
            RECT r;
            GetWindowRect(h, out r);
            list.Add(new ChildInfo {
                Hwnd = h.ToInt64(),
                ClassName = sb.ToString(),
                Visible = IsWindowVisible(h),
                Left = r.Left,
                Top = r.Top,
                Right = r.Right,
                Bottom = r.Bottom,
                Width = r.Right - r.Left,
                Height = r.Bottom - r.Top,
                ClientLeft = r.Left - pOrigin.X,
                ClientTop = r.Top - pOrigin.Y,
                ClientWidth = r.Right - r.Left,
                ClientHeight = r.Bottom - r.Top,
                IsDirectChild = true
            });
            return true;
        }, IntPtr.Zero);
        return list;
    }
}
"@

[Win32Perf]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null
Add-Type -AssemblyName System.Windows.Forms

$proc = Get-Process -Id $ProcessId -ErrorAction Stop
$hwnd = [Win32Perf]::FindMainFormHwnd($ProcessId)
if ($hwnd -eq [IntPtr]::Zero) {
  $hwnd = $proc.MainWindowHandle
}
if ($hwnd -eq [IntPtr]::Zero) {
  throw "Main Form HWND not found for PID $ProcessId"
}

function Get-Snapshot {
  $wr = New-Object Win32Perf+RECT
  $cr = New-Object Win32Perf+RECT
  $pt = New-Object Win32Perf+POINT
  $pt.X = 0; $pt.Y = 0
  [Win32Perf]::GetWindowRect($hwnd, [ref]$wr) | Out-Null
  [Win32Perf]::GetClientRect($hwnd, [ref]$cr) | Out-Null
  [Win32Perf]::ClientToScreen($hwnd, [ref]$pt) | Out-Null
  $dpi = [Win32Perf]::GetDpiForWindow($hwnd)
  $children = [Win32Perf]::GetDirectChildren($hwnd)
  # Identify feed child: direct child whose size is smaller than full client area (or second WebView2 host control)
  $feed = $null
  foreach ($c in $children) {
    if ($c.ClassName -like "WindowsForms10.Window.*") {
      $isFull = ([Math]::Abs($c.Width - ($cr.Right - $cr.Left)) -le 4) -and ([Math]::Abs($c.Height - ($cr.Bottom - $cr.Top)) -le 4)
      if (-not $isFull) {
        $feed = $c
        break
      }
    }
  }
  return [PSCustomObject]@{
    tsMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    dpi = $dpi
    scale = [Math]::Round($dpi / 96.0, 4)
    window = @{ left = $wr.Left; top = $wr.Top; width = ($wr.Right - $wr.Left); height = ($wr.Bottom - $wr.Top) }
    clientOrigin = @{ x = $pt.X; y = $pt.Y }
    clientSize = @{ width = ($cr.Right - $cr.Left); height = ($cr.Bottom - $cr.Top) }
    childCount = $children.Count
    feed = $feed
    children = $children
  }
}

switch ($Action) {
  "inspect" {
    Get-Snapshot | ConvertTo-Json -Depth 5 -Compress
  }
  "drag_resize_snap" {
    [Win32Perf]::ShowWindow($hwnd, 9) | Out-Null
    [Win32Perf]::SetForegroundWindow($hwnd) | Out-Null
    $screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $baseX = $screen.X + 80
    $baseY = $screen.Y + 60
    $steps = 28
    $sleepMs = [Math]::Max(12, [int]($DurationMs / $steps))
    $samples = @()
    # Smooth drag-resize shrink & grow
    for ($i = 0; $i -lt $steps; $i++) {
      $t = $i / [double]($steps - 1)
      $wave = [Math]::Sin($t * [Math]::PI * 2.0)
      $w = [int](1280 + $wave * 320)
      $h = [int](820 + $wave * 180)
      [Win32Perf]::MoveWindow($hwnd, $baseX, $baseY, $w, $h, $true) | Out-Null
      $samples += (Get-Snapshot)
      Start-Sleep -Milliseconds $sleepMs
    }
    # Snap left half
    $halfW = [int]($screen.Width / 2)
    [Win32Perf]::MoveWindow($hwnd, $screen.X, $screen.Y, $halfW, $screen.Height, $true) | Out-Null
    Start-Sleep -Milliseconds 180
    $samples += (Get-Snapshot)
    # Snap right half
    [Win32Perf]::MoveWindow($hwnd, $screen.X + $halfW, $screen.Y, $halfW, $screen.Height, $true) | Out-Null
    Start-Sleep -Milliseconds 180
    $samples += (Get-Snapshot)
    # Maximize
    [Win32Perf]::ShowWindow($hwnd, 3) | Out-Null
    Start-Sleep -Milliseconds 220
    $samples += (Get-Snapshot)
    # Restore
    [Win32Perf]::ShowWindow($hwnd, 9) | Out-Null
    [Win32Perf]::MoveWindow($hwnd, $baseX, $baseY, 1360, 860, $true) | Out-Null
    Start-Sleep -Milliseconds 180
    $samples += (Get-Snapshot)
    @{ action = $Action; samples = $samples } | ConvertTo-Json -Depth 5 -Compress
  }
  "move_monitor" {
    [Win32Perf]::ShowWindow($hwnd, 9) | Out-Null
    [Win32Perf]::SetForegroundWindow($hwnd) | Out-Null
    $screens = [System.Windows.Forms.Screen]::AllScreens
    $chosen = $screens[0]
    if ($TargetDpi -gt 0) {
      foreach ($sc in $screens) {
        $pt = New-Object Win32Perf+POINT
        $pt.X = $sc.Bounds.X + 20; $pt.Y = $sc.Bounds.Y + 20
        $hm = [Win32Perf]::MonitorFromPoint($pt, 2)
        $dx = [uint32]0; $dy = [uint32]0
        [Win32Perf]::GetDpiForMonitor($hm, 0, [ref]$dx, [ref]$dy) | Out-Null
        if ([int]$dx -eq $TargetDpi) { $chosen = $sc; break }
      }
    } elseif ($MonitorIndex -lt $screens.Length) {
      $chosen = $screens[$MonitorIndex]
    }
    $target = $chosen.WorkingArea
    $w = [Math]::Min(1280, $target.Width - 60)
    $h = [Math]::Min(820, $target.Height - 60)
    $x = $target.X + 30
    $y = $target.Y + 30
    $before = Get-Snapshot
    $moveStartMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    [Win32Perf]::MoveWindow($hwnd, $x, $y, $w, $h, $true) | Out-Null
    # Second MoveWindow after DPI scale change ensures WinForms settles onto target monitor geometry
    Start-Sleep -Milliseconds 12
    [Win32Perf]::MoveWindow($hwnd, $x, $y, $w, $h, $true) | Out-Null
    $samples = @()
    $endMs = $moveStartMs + $DurationMs
    while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $endMs) {
      $samples += (Get-Snapshot)
      Start-Sleep -Milliseconds $PollMs
    }
    @{
      action = $Action
      monitorIndex = $MonitorIndex
      targetDpi = $TargetDpi
      monitorName = $chosen.DeviceName
      moveStartMs = $moveStartMs
      before = $before
      samples = $samples
    } | ConvertTo-Json -Depth 5 -Compress
  }
  "continuous_resize" {
    [Win32Perf]::ShowWindow($hwnd, 9) | Out-Null
    $screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $baseX = $screen.X + 80
    $baseY = $screen.Y + 60
    $endMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $DurationMs
    $i = 0
    while ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -lt $endMs) {
      $wave = [Math]::Sin($i * 0.35)
      $w = [int](1240 + $wave * 240)
      $h = [int](800 + $wave * 140)
      [Win32Perf]::MoveWindow($hwnd, $baseX, $baseY, $w, $h, $true) | Out-Null
      $i++
      Start-Sleep -Milliseconds 35
    }
    [Win32Perf]::MoveWindow($hwnd, $baseX, $baseY, 1360, 860, $true) | Out-Null
    @{ action = $Action; steps = $i } | ConvertTo-Json -Compress
  }
  default {
    throw "Unknown action: $Action"
  }
}
