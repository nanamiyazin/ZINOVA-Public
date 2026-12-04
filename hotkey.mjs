// キー・マウス送信(Windows専用): トリガーが発動したとき、このPCでキーやマウスのボタンを押します。
// STE(Stream to Earn)など、ゲーム側のホットキーを呼び出せます。
// 常駐の PowerShell を1つ起動し、keybd_event / mouse_event で操作します(ゲームにも届くよう、スキャンコードも付けます)。
import { spawn } from 'node:child_process';

// 名前 → "仮想キー番号" (末尾の ! は拡張キー)
const K = {};
for (let i = 0; i < 26; i++) K[String.fromCharCode(65 + i)] = String(65 + i);
for (let i = 0; i < 10; i++) { K[String(i)] = String(48 + i); K['Num' + i] = String(0x60 + i); }
for (let i = 1; i <= 24; i++) K['F' + i] = String(0x6F + i);
Object.assign(K, {
  Esc: '27', Tab: '9', CapsLock: '20', Enter: '13', Space: '32', Backspace: '8',
  LShift: '160', RShift: '161', LCtrl: '162', RCtrl: '163!', LAlt: '164', RAlt: '165!', LWin: '91!', RWin: '92!', Menu: '93!',
  PrintScr: '44!', ScrollLock: '145', Pause: '19', NumLock: '144!',
  Ins: '45!', Del: '46!', Home: '36!', End: '35!', PgUp: '33!', PgDn: '34!', Left: '37!', Up: '38!', Right: '39!', Down: '40!',
  NumMul: '106', NumAdd: '107', NumSub: '109', NumDot: '110', NumDiv: '111!', NumEnter: '13!',
  '`': '192', '-': '189', '=': '187', '[': '219', ']': '221', '\\': '220', ';': '186', "'": '222', ',': '188', '.': '190', '/': '191',
});
const ALIAS = { Insert: 'Ins', Delete: 'Del', PageUp: 'PgUp', PageDown: 'PgDn', Escape: 'Esc' };
const MODTOK = { Ctrl: '17', Shift: '16', Alt: '18', Win: '91!' };
// マウス: [押す, 離す, データ]  (mouse_event のフラグ)
const MOUSE = { Left: [0x2, 0x4, 0], Right: [0x8, 0x10, 0], Middle: [0x20, 0x40, 0], X1: [0x80, 0x100, 1], X2: [0x80, 0x100, 2] };
const WHEEL = { WheelUp: 120, WheelDown: -120 };
const TYPES = new Set(['tap', 'hold', 'down', 'up']);

const modsOf = (s) => {
  const out = [];
  for (const p of String(s || 'None').split('+').map((x) => x.trim()).filter((x) => x && x !== 'None')) {
    if (!MODTOK[p]) return null;
    if (!out.includes(MODTOK[p])) out.push(MODTOK[p]);
  }
  return out;
};

// ページから来た手順を検査して、実行用の動作列(D=押す / U=離す / M=マウス / W=待つ)にする。使えないものがあれば null
export function buildPlan(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > 10) return null;
  const plan = []; let total = 0;
  const wait = (ms) => { if (ms > 0) { plan.push(['W', ms]); total += ms; } };
  for (const s of steps) {
    if (!s || typeof s !== 'object') return null;
    const ty = TYPES.has(s.ty) ? s.ty : 'tap';
    const ms = Math.max(0, Math.min(60000, Math.floor(+s.ms) || 0));
    const mods = modsOf(s.mod); if (!mods) return null;
    const dn = (list) => plan.push(['D', list]), up = (list) => plan.push(['U', list.slice().reverse()]);
    if (s.t === 'm' && WHEEL[s.k] !== undefined) {
      if (mods.length) dn(mods);
      plan.push(['M', 0x800, WHEEL[s.k]]);
      if (mods.length) up(mods);
      wait(ms); continue;
    }
    let press, release;
    if (s.t === 'm') {
      const m = MOUSE[s.k]; if (!m) return null;
      press = () => plan.push(['M', m[0], m[2]]); release = () => plan.push(['M', m[1], m[2]]);
    } else {
      const name = ALIAS[s.k] || s.k, tok = K[name]; if (!tok) return null;
      press = () => dn([tok]); release = () => up([tok]);
    }
    if (ty === 'tap') { if (mods.length) dn(mods); press(); wait(50); release(); if (mods.length) up(mods); wait(ms); }
    else if (ty === 'hold') { if (mods.length) dn(mods); press(); wait(Math.max(20, ms)); release(); if (mods.length) up(mods); }
    else if (ty === 'down') { if (mods.length) dn(mods); press(); wait(ms); }
    else { release(); if (mods.length) up(mods); wait(ms); }
  }
  return total > 60000 ? null : plan;
}

const PS = `
$sig='[DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, uint f, UIntPtr e); [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint c, uint t); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, UIntPtr e);'
Add-Type -MemberDefinition $sig -Name K -Namespace W
while($true){
  $l=[Console]::In.ReadLine(); if($l -eq $null){break}
  $c=$l.Substring(0,1); $a=$l.Substring(2).Split(':')
  if($c -eq 'M'){ [W.K]::mouse_event([uint32]$a[0],0,0,[int]$a[1],[UIntPtr]::Zero) }
  else {
    foreach($t in $a[0].Split(',')){
      $e=$t.EndsWith('!'); $k=[int]($t.TrimEnd('!')); $f=0; if($e){$f=1}; if($c -eq 'U'){$f=$f -bor 2}
      $sc=[W.K]::MapVirtualKey($k,0); [W.K]::keybd_event([byte]$k,[byte]$sc,[uint32]$f,[UIntPtr]::Zero)
    }
  }
}`;

export function createHotkey({ log = () => {} } = {}) {
  let ps = null, count = 0, win = 0, chain = Promise.resolve();
  function start() {
    if (ps) return true;
    try {
      const enc = Buffer.from(PS, 'utf16le').toString('base64');
      ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      ps.on('error', (e) => { log(`ホットキー: PowerShellを起動できません(${e.message})`); ps = null; });
      ps.on('exit', () => { ps = null; });
      ps.stdin.on('error', () => {});
      return true;
    } catch (e) { log(`ホットキー: 起動できません(${e.message})`); ps = null; return false; }
  }
  const sleep = (ms) => new Promise((f) => setTimeout(f, ms));
  const send = (line) => { try { if (ps) ps.stdin.write(line + '\n'); } catch (e) { /* 次回に起動し直します */ } };
  // 手順を実行する(順番待ち)。戻り値: { ok, message }
  function run(steps, why = '') {
    if (process.platform !== 'win32') return { ok: false, message: 'ホットキーの送信は、Windowsの中継プログラムだけで使えます' };
    const plan = buildPlan(steps);
    if (!plan) return { ok: false, message: 'ホットキーの手順が正しくありません(キー名・待ち時間を確認してください)' };
    const now = Date.now();
    if (now - win > 10000) { win = now; count = 0; }   // 10秒に200動作まで(暴走防止)
    count += plan.length;
    if (count > 200) return { ok: false, message: 'ホットキーを送りすぎています。少し待ってください' };
    if (!start()) return { ok: false, message: 'PowerShellを起動できません' };
    log(`ホットキー ▶ ${steps.length}手順${why ? '  (' + why + ')' : ''}`);
    chain = chain.then(async () => {
      let held = [];   // 途中で止まっても、押しっぱなしにならないように
      try {
        for (const a of plan) {
          if (a[0] === 'W') await sleep(a[1]);
          else if (a[0] === 'M') send(`M:${a[1]}:${a[2]}`);
          else if (a[0] === 'D') { send(`D:${a[1].join(',')}`); held.push(...a[1]); }
          else { send(`U:${a[1].join(',')}`); held = held.filter((t) => !a[1].includes(t)); }
        }
      } catch (e) { log(`ホットキー: エラー(${e.message})`); }
      if (held.length) send(`U:${held.reverse().join(',')}`);   // 「押す」だけの手順は、そのまま押したままにします
      held = [];
    });
    return { ok: true, message: `ホットキーを送りました(${steps.length}手順)` };
  }
  function stop() { try { if (ps) ps.stdin.end(); } catch (e) {} try { if (ps) ps.kill(); } catch (e) {} ps = null; }
  return { run, stop };
}
