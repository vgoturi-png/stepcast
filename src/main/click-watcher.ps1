# Step mode helper. While a recording runs, it watches for left and right mouse clicks, saves a picture
# of the clicked window with a red circle on the click, and prints one JSON line per step.
# Local only: no network access, and no keyboard input is read.
# Inputs (environment): SC_STEP_DIR (output folder), SC_OWN_PID (Stepcast's process; its windows are ignored).
# Control files in SC_STEP_DIR: ".paused" skips clicks, ".stop" ends the helper.
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class ClickWatcher {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);

  static StreamWriter output;

  static Rectangle Bounds(IntPtr h) {
    RECT r;
    // The visible frame, without the invisible resize border.
    if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) GetWindowRect(h, out r);
    // Leave out the outermost pixel: it is a see-through border that tints through whatever is behind.
    return Rectangle.FromLTRB(r.Left + 1, r.Top + 1, r.Right - 1, r.Bottom - 1);
  }

  static string Json(string s) {
    StringBuilder b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < 32 || c > 126) b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }

  static void Capture(string dir, int ownPid, string button, int number) {
    POINT p;
    GetCursorPos(out p);
    IntPtr root = GetAncestor(WindowFromPoint(p), 2); // top-level window under the pointer
    if (root == IntPtr.Zero) return;
    uint pid;
    GetWindowThreadProcessId(root, out pid);
    if (pid == ownPid) return; // never capture clicks on Stepcast itself

    StringBuilder cls = new StringBuilder(256);
    GetClassName(root, cls, cls.Capacity);
    Rectangle area = Bounds(root);
    IntPtr titled = root;

    // Menus and drop-downs are separate windows: include the window of the same app behind them.
    IntPtr front = GetForegroundWindow();
    uint frontPid;
    GetWindowThreadProcessId(front, out frontPid);
    if (front != IntPtr.Zero && front != root && frontPid == pid) {
      area = Rectangle.Union(area, Bounds(front));
      titled = front;
    }

    StringBuilder text = new StringBuilder(512);
    GetWindowText(titled, text, text.Capacity);
    string title = text.ToString();
    string kind = cls.ToString();
    if (kind == "Shell_TrayWnd") title = "Taskbar";
    else if (kind == "Progman" || kind == "WorkerW") title = "Desktop";

    Rectangle screen = new Rectangle(GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79));
    area.Intersect(screen);
    if (area.Width < 2 || area.Height < 2) return;

    long when = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
    int x = p.X - area.Left;
    int y = p.Y - area.Top;
    string file = Path.Combine(dir, "step-" + when.ToString(CultureInfo.InvariantCulture) + "-" + number + ".png");

    using (Bitmap bmp = new Bitmap(area.Width, area.Height, PixelFormat.Format24bppRgb)) {
      using (Graphics g = Graphics.FromImage(bmp)) {
        g.CopyFromScreen(area.Left, area.Top, 0, 0, area.Size);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        int radius = Math.Max(20, Math.Min(area.Width, area.Height) / 36);
        Rectangle ring = new Rectangle(x - radius, y - radius, radius * 2, radius * 2);
        using (SolidBrush fill = new SolidBrush(Color.FromArgb(50, 235, 30, 40))) g.FillEllipse(fill, ring);
        using (Pen pen = new Pen(Color.FromArgb(235, 30, 40), Math.Max(4, radius / 5))) g.DrawEllipse(pen, ring);
      }
      using (FileStream stream = new FileStream(file, FileMode.CreateNew)) bmp.Save(stream, ImageFormat.Png);
    }

    output.WriteLine("{\"file\":" + Json(file) + ",\"x\":" + x + ",\"y\":" + y + ",\"screenX\":" + p.X + ",\"screenY\":" + p.Y +
      ",\"title\":" + Json(title) + ",\"button\":\"" + button + "\",\"time\":" + when + "}");
  }

  public static void Run(string dir, int ownPid) {
    SetProcessDPIAware();
    output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    output.AutoFlush = true;
    GetAsyncKeyState(1);
    GetAsyncKeyState(2);
    string stop = Path.Combine(dir, ".stop");
    string paused = Path.Combine(dir, ".paused");
    bool leftDown = false, rightDown = false;
    int number = 0, ticks = 0;
    output.WriteLine("{\"ready\":true}");
    while (!File.Exists(stop)) {
      short left = GetAsyncKeyState(1);
      short right = GetAsyncKeyState(2);
      // Bit 15: held now. Bit 0: pressed since the last look (catches very quick clicks).
      bool leftClick = !leftDown && ((left & 0x8000) != 0 || (left & 1) != 0);
      bool rightClick = !rightDown && ((right & 0x8000) != 0 || (right & 1) != 0);
      leftDown = (left & 0x8000) != 0;
      rightDown = (right & 0x8000) != 0;
      if ((leftClick || rightClick) && !File.Exists(paused)) {
        try { Capture(dir, ownPid, leftClick ? "left" : "right", ++number); }
        catch (Exception e) { Console.Error.WriteLine(e.Message); }
      }
      if (++ticks % 100 == 0) {
        try { Process.GetProcessById(ownPid); } catch (ArgumentException) { return; } // Stepcast has closed
      }
      Thread.Sleep(10);
    }
  }
}
'@

[ClickWatcher]::Run($env:SC_STEP_DIR, [int]$env:SC_OWN_PID)
