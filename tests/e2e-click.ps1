# Used by `--e2e --e2e-steps`: shows a small test window, clicks it twice, restores the pointer, closes.
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Namespace T -Name M -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern bool GetCursorPos(out System.Drawing.Point p);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, System.UIntPtr e);
[DllImport("user32.dll")] public static extern System.IntPtr WindowFromPoint(System.Drawing.Point p);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);
'@ -ReferencedAssemblies System.Drawing
[void][T.M]::SetProcessDPIAware()

function Wait-Pumped($ms) {
  $end = (Get-Date).AddMilliseconds($ms)
  while ((Get-Date) -lt $end) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 15 }
}

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Stepcast step test'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point 220, 180
$form.Size = New-Object System.Drawing.Size 460, 300
$form.TopMost = $true
$button = New-Object System.Windows.Forms.Button
$button.Text = 'Save report'
$button.Location = New-Object System.Drawing.Point 150, 90
$button.Size = New-Object System.Drawing.Size 150, 50
$form.Controls.Add($button)
$form.Show()
$form.Activate()
Wait-Pumped 1200

$old = New-Object System.Drawing.Point
[void][T.M]::GetCursorPos([ref]$old)
$targets = @($button.PointToScreen((New-Object System.Drawing.Point 75, 25)), $form.PointToScreen((New-Object System.Drawing.Point 60, 200)))
$done = 0
foreach ($p in $targets) {
  [void][T.M]::SetCursorPos($p.X, $p.Y)
  Wait-Pumped 200
  $owner = [uint32]0
  [void][T.M]::GetWindowThreadProcessId([T.M]::WindowFromPoint($p), [ref]$owner)
  # Only click if the point really is on this test window.
  if ($owner -eq $PID) {
    [T.M]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
    Wait-Pumped 90
    [T.M]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
    $done++
  }
  Wait-Pumped 900
}
[void][T.M]::SetCursorPos($old.X, $old.Y)
$form.Close()
Write-Output "clicked $done"
