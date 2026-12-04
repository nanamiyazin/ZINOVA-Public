// PCのメインモニターに、動画・画像を全画面で映します(Windowsのみ)
// 透明なクリックを通す窓(いつも最前面・音なし・操作の邪魔をしません)を、PowerShell(WPF)で作ります。音は、OBSの動画オーバーレイだけから出ます。
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PS = String.raw`
Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase
$sig='[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h,int i); [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h,int i,int v);'
Add-Type -MemberDefinition $sig -Name N -Namespace W2
$global:q=New-Object 'System.Collections.Concurrent.ConcurrentQueue[string]'
$rs=[runspacefactory]::CreateRunspace(); $rs.Open(); $rs.SessionStateProxy.SetVariable('q',$global:q)
$rd=[powershell]::Create(); $rd.Runspace=$rs
[void]$rd.AddScript({ while($true){ $l=[Console]::In.ReadLine(); if($null -eq $l){ $q.Enqueue('QUIT'); break }; $q.Enqueue($l) } })
[void]$rd.BeginInvoke()
$global:pend=New-Object System.Collections.Queue
$global:busy=$false
$w=New-Object System.Windows.Window
$w.WindowStyle='None'; $w.ResizeMode='NoResize'; $w.AllowsTransparency=$true; $w.Background=[System.Windows.Media.Brushes]::Black
$w.Topmost=$true; $w.ShowInTaskbar=$false; $w.ShowActivated=$false; $w.WindowStartupLocation='Manual'
$w.Left=0; $w.Top=0; $w.Width=[System.Windows.SystemParameters]::PrimaryScreenWidth; $w.Height=[System.Windows.SystemParameters]::PrimaryScreenHeight
$g=New-Object System.Windows.Controls.Grid
$global:me=New-Object System.Windows.Controls.MediaElement
$global:me.LoadedBehavior='Manual'; $global:me.UnloadedBehavior='Manual'; $global:me.Volume=0; $global:me.IsMuted=$true; $global:me.Stretch='Uniform'
$global:im=New-Object System.Windows.Controls.Image; $global:im.Stretch='Uniform'
[void]$g.Children.Add($global:me); [void]$g.Children.Add($global:im); $w.Content=$g
$h=(New-Object System.Windows.Interop.WindowInteropHelper($w)).EnsureHandle()
$e=[W2.N]::GetWindowLong($h,-20); [void][W2.N]::SetWindowLong($h,-20,($e -bor 0x20 -bor 0x80 -bor 0x08000000))
$global:hide=New-Object System.Windows.Threading.DispatcherTimer
function Stop-Cur { $global:hide.Stop(); try{$global:me.Stop()}catch{}; $global:me.Source=$null; $global:im.Source=$null; $w.Hide(); $global:busy=$false }
function Play-One($kind,$dur,$uri){
  $global:busy=$true
  try{
    if($kind -eq 'i'){
      $b=New-Object System.Windows.Media.Imaging.BitmapImage; $b.BeginInit(); $b.CacheOption='OnLoad'; $b.UriSource=[Uri]$uri; $b.EndInit()
      $global:me.Visibility='Collapsed'; $global:im.Visibility='Visible'; $global:im.Source=$b; if($dur -le 0){$dur=5}
    } else {
      $global:im.Visibility='Collapsed'; $global:im.Source=$null; $global:me.Visibility='Visible'; $global:me.Source=[Uri]$uri; $global:me.Play()
    }
    $w.Show()
    if($dur -gt 0){ $global:hide.Interval=[TimeSpan]::FromSeconds($dur); $global:hide.Start() }
  } catch { Stop-Cur }
}
$global:hide.Add_Tick({ Stop-Cur })
$global:me.Add_MediaEnded({ Stop-Cur })
$global:me.Add_MediaFailed({ Stop-Cur })
$poll=New-Object System.Windows.Threading.DispatcherTimer; $poll.Interval=[TimeSpan]::FromMilliseconds(100)
$poll.Add_Tick({
  $l=$null
  while($global:q.TryDequeue([ref]$l)){
    if($l -eq 'QUIT'){ [Environment]::Exit(0) }
    if($l.StartsWith('S')){ $global:pend.Clear(); Stop-Cur }
    elseif($l.StartsWith('P|')){ if($global:pend.Count -lt 5){ $global:pend.Enqueue($l) } }
  }
  if(-not $global:busy -and $global:pend.Count -gt 0){ $p=([string]$global:pend.Dequeue()).Split('|',4); Play-One $p[1] ([int]$p[2]) $p[3] }
})
$poll.Start()
[System.Windows.Threading.Dispatcher]::Run()
`;

export function createMonitor({ log = () => {} } = {}) {
  let ps = null;
  function start() {
    if (ps) return true;
    try {
      const enc = Buffer.from(PS, 'utf16le').toString('base64');
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      ps.on('error', (e) => { log(`モニター表示: PowerShellを起動できません(${e.message})`); ps = null; });
      ps.on('exit', () => { ps = null; });
      ps.stdin.on('error', () => {});
      return true;
    } catch (e) { log(`モニター表示: 起動できません(${e.message})`); ps = null; return false; }
  }
  // src: 画像・動画の場所(http のURL か、ローカルのファイルの絶対パス) / isImg / dur: 秒(0=自動)
  function play({ url, file, isImg, dur }) {
    if (process.platform !== 'win32') return { ok: false, message: 'モニターへの表示は、Windowsの中継プログラムだけで使えます' };
    let uri = '';
    try { uri = file ? pathToFileURL(file).href : String(url || ''); } catch { uri = ''; }
    if (!/^(file|https?):\/\//i.test(uri) || /[\r\n|]/.test(uri)) return { ok: false, message: '動画・画像の場所が正しくありません' };
    if (!start()) return { ok: false, message: 'PowerShellを起動できません' };
    const d = Math.min(3600, Math.max(0, Math.round(+dur) || 0));
    try { ps.stdin.write(`P|${isImg ? 'i' : 'v'}|${d}|${uri}\n`); } catch { return { ok: false, message: 'モニター表示に送れませんでした' }; }
    return { ok: true };
  }
  function clear() { try { if (ps) ps.stdin.write('S\n'); } catch {} }
  function stop() { try { if (ps) ps.stdin.end(); } catch {} try { if (ps) ps.kill(); } catch {} ps = null; }
  return { play, clear, stop };
}
