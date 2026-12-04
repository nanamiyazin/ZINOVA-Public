// 指定したフォルダの Minecraft(Java版)サーバーを、中継プログラムから起動・停止するモジュール。
// 安全のため: 接続コードが必要 / フォルダの中の .jar だけ起動できる / 決まった形(java -jar ... nogui)でしか起動しない /
//            シェルを使わない / EULAには、自動では同意しない / 任意のコマンドは、ここからは送れない(停止だけ)
import { spawn } from 'node:child_process';
import { existsSync, statSync, readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import path from 'node:path';

const JAR_RE = /^[\w.\-+ ]{1,120}\.jar$/i;
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

export function scanDir(dirIn) {
  const dir = String(dirIn || '').trim().replace(/^"(.*)"$/, '$1');
  if (!dir || dir.length > 500 || /[\u0000-\u001f]/.test(dir)) return { ok: false, message: 'フォルダの場所を入れてください' };
  if (!path.isAbsolute(dir)) return { ok: false, message: 'フォルダは、C:\\ から始まる全部の場所(絶対パス)で入れてください' };
  let st;
  try { st = statSync(dir); } catch { return { ok: false, message: 'そのフォルダが見つかりません' }; }
  if (!st.isDirectory()) return { ok: false, message: 'フォルダではありません' };
  let jars = [];
  try { jars = readdirSync(dir).filter((f) => JAR_RE.test(f)); } catch { return { ok: false, message: 'フォルダの中を読めませんでした' }; }
  if (!jars.length) return { ok: false, message: 'フォルダの中に、サーバーの .jar ファイルがありません' };
  const pref = (f) => (/^server\.jar$/i.test(f) ? 0 : /(server|paper|spigot|purpur|folia|fabric|forge|bukkit)/i.test(f) ? 1 : 2);
  jars.sort((a, b) => pref(a) - pref(b) || a.localeCompare(b));
  let eula = false;
  try { eula = /^\s*eula\s*=\s*true\s*$/im.test(readFileSync(path.join(dir, 'eula.txt'), 'utf8')); } catch {}
  return { ok: true, dir, jars, jar: jars[0], eula, hasProps: existsSync(path.join(dir, 'server.properties')) };
}

// server.properties の RCON の3行だけを書き換える(元のファイルは、1回だけ .bak-giftlive に写しておく)
export function writeRcon(dir, port, password) {
  const f = path.join(dir, 'server.properties');
  let txt = '';
  if (existsSync(f)) { txt = readFileSync(f, 'utf8'); const b = f + '.bak-giftlive'; if (!existsSync(b)) copyFileSync(f, b); }
  const want = { 'enable-rcon': 'true', 'rcon.port': String(port), 'rcon.password': password };
  const lines = txt ? txt.split(/\r?\n/) : [];
  const done = new Set();
  const out = lines.map((ln) => { const m = /^\s*([\w.\-]+)\s*=/.exec(ln); if (m && m[1] in want) { done.add(m[1]); return `${m[1]}=${want[m[1]]}`; } return ln; });
  for (const k of Object.keys(want)) if (!done.has(k)) out.push(`${k}=${want[k]}`);
  writeFileSync(f, out.join('\n').replace(/\n*$/, '\n'));
}

export function createMcServer(opt = {}) {
  const o = { java: 'java', log: () => {}, onChange: () => {}, onLine: () => {}, ...opt };
  const st = { proc: null, dir: '', jar: '', startedAt: 0, ready: false, stopping: false, killTimer: null, lines: [], exit: '' };
  const state = () => ({ type: 'mcSrvState', running: !!st.proc, ready: st.ready, stopping: st.stopping, dir: st.dir, jar: st.jar, startedAt: st.startedAt, exit: st.exit });
  const push = (line) => {
    line = line.replace(ANSI, '').slice(0, 300);
    if (!line.trim()) return;
    st.lines.push(line); if (st.lines.length > 200) st.lines.shift();
    if (!st.ready && /Done \(/.test(line)) { st.ready = true; o.onChange(); }
    o.onLine(line);
  };
  function start(dirIn, jar, mem, rcon) {
    if (st.proc) return { ok: false, message: 'すでに起動しています' };
    const sc = scanDir(dirIn);
    if (!sc.ok) return sc;
    if (!sc.jars.includes(jar)) return { ok: false, message: 'そのjarファイルは、フォルダの中にありません(「フォルダを確認」をやり直してください)' };
    if (!sc.eula) return { ok: false, message: 'EULA(利用規約)に同意が必要です。フォルダの eula.txt を開いて、eula=true に書き換えてから、もう一度起動してください(Mojangの規約をご確認ください)' };
    const m = Math.min(65536, Math.max(512, Math.round(Number(mem) || 2048)));
    if (rcon && rcon.write) {
      const pw = String(rcon.password || '');
      if (!pw || /[\r\n\u0000]/.test(pw) || pw.length > 200) return { ok: false, message: 'RCONのパスワードを入れてください(改行は使えません)' };
      try { writeRcon(sc.dir, Math.min(65535, Math.max(1, Math.round(Number(rcon.port) || 25575))), pw); } catch (e) { return { ok: false, message: `server.properties を書き換えられませんでした: ${e.code || e.message}` }; }
    }
    st.lines.length = 0; st.ready = false; st.stopping = false; st.exit = '';
    let p;
    try { p = spawn(o.java, [`-Xmx${m}M`, `-Xms${Math.min(m, 1024)}M`, '-jar', jar, 'nogui'], { cwd: sc.dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false }); }
    catch (e) { return { ok: false, message: `起動できませんでした: ${e.message}` }; }
    st.proc = p; st.dir = sc.dir; st.jar = jar; st.startedAt = Date.now();
    let buf = '';
    const feed = (d) => { buf += d.toString('utf8'); const parts = buf.split(/\r?\n/); buf = parts.pop(); parts.forEach(push); };
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.stdin.on('error', () => {});
    p.on('error', (e) => {
      st.exit = e.code === 'ENOENT' ? 'Javaが見つかりません。Javaをインストールしてください(マイクラのバージョンに合うもの)' : `起動エラー: ${e.message}`;
      o.log(`Minecraftサーバー: ${st.exit}`); cleanup();
    });
    p.on('exit', (code, sig) => { if (!st.exit) st.exit = `終了しました(コード ${code ?? sig})`; o.log(`Minecraftサーバー: ${st.exit}`); push(`--- ${st.exit} ---`); cleanup(); });
    o.log(`Minecraftサーバーを起動します: ${sc.dir} / ${jar} / メモリ ${m}MB`);
    o.onChange();
    return { ok: true, message: '起動しました。ワールドの読み込みが終わるまで、少し待ってください(下のログに「Done」と出ます)' };
  }
  function cleanup() { clearTimeout(st.killTimer); st.proc = null; st.ready = false; st.stopping = false; o.onChange(); }
  // stop を送って、ワールドを保存させてから終わらせる(30秒たっても終わらなければ、強制終了)
  function stop() {
    const p = st.proc;
    if (!p) return Promise.resolve({ ok: false, message: '起動していません' });
    return new Promise((resolve) => {
      if (st.stopping) { p.once('exit', () => resolve({ ok: true, message: '停止しました' })); return; }
      st.stopping = true; o.onChange();
      p.once('exit', () => resolve({ ok: true, message: '停止しました' }));
      try { p.stdin.write('stop\n'); } catch {}
      st.killTimer = setTimeout(() => { try { p.kill(); } catch {} }, 30000);
    });
  }
  return { state, start, stop, scan: scanDir, lines: () => st.lines.slice(-100), running: () => !!st.proc };
}
