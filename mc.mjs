// Minecraft(Java版)サーバーへ、RCONでコマンドを送るモジュール。外部ライブラリには依存しません。
// 安全のため: 「有効にする」まで何も送らない / 接続コードが必要 / 送る間隔と数に上限 /
//            危険なコマンド(stop・op・ban など)は送らない / 視聴者の名前は安全な文字だけにして埋め込む
import net from 'node:net';
import { timingSafeEqual } from 'node:crypto';

const clampInt = (v, a, b) => Math.max(a, Math.min(b, Math.round(Number(v) || 0)));
const HOST_RE = /^[A-Za-z0-9._-]{1,100}$/;

// サーバーの管理に関わるコマンドは、このプログラムからは送りません
const BLOCKED = new Set([
  'stop', 'op', 'deop', 'ban', 'ban-ip', 'pardon', 'pardon-ip', 'whitelist', 'save-off', 'save-on', 'save-all',
  'reload', 'debug', 'perf', 'publish', 'setidletimeout', 'transfer', 'kick', 'rcon', 'datapack', 'function',
]);

// 視聴者の名前などを、コマンドに埋め込める安全な文字だけにする(@ " \ / ; 改行などは取り除く)
export const safeVar = (v) => String(v ?? '').replace(/[^\p{L}\p{N} _.\-]/gu, '').replace(/\s+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
const VAR_KEYS = new Set(['user', 'gift', 'count', 'coins', 'rarity', 'item', 'mode']);

export function buildCommand(tpl, vars) {
  let t = String(tpl ?? '').replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim();
  t = t.replace(/\{(\w+)\}/g, (m, k) => (k === 'nickname' ? safeVar(vars?.user) : VAR_KEYS.has(k) ? safeVar(vars?.[k]) : m));   // {nickname} は {user}(送った人)と同じ
  t = t.replace(/^\/+/, '').trim();
  return t;
}

// 送ってよいコマンドか調べる。だめなら理由を返す
export function checkCommand(cmd) {
  if (!cmd) return '空のコマンドです';
  if (Buffer.byteLength(cmd) > 400) return 'コマンドが長すぎます(400バイトまで)';
  let c = cmd;
  const i = c.toLowerCase().lastIndexOf(' run ');
  if (c.toLowerCase().startsWith('execute') && i >= 0) c = c.slice(i + 5).trim().replace(/^\/+/, '');
  const first = c.split(/\s+/)[0].toLowerCase().replace(/^minecraft:/, '');
  if (BLOCKED.has(first)) return `「${first}」は、安全のため送れません`;
  return '';
}

export function createMc(opt = {}) {
  const o = { armMs: 2 * 3600e3, log: () => {}, onChange: () => {}, onResult: () => {}, now: () => Date.now(), ...opt };
  const cfg = { host: '127.0.0.1', port: 25575, password: '', gapMs: 250 };
  const st = { armedBy: null, armedAt: 0, timer: null, sock: null, authed: false, connecting: null, sent: 0, err: '', fails: 0, lockUntil: 0, gen: 0, queue: [], busy: false };
  const res = (ok, message) => { const r = { ok, message, scope: 'mc' }; o.onResult(r); return r; };

  function state() {
    return {
      type: 'mcState', configured: !!cfg.password, host: cfg.host, port: cfg.port, gapMs: cfg.gapMs,
      armed: !!st.armedBy, armedAt: st.armedAt, armMinutes: Math.round(o.armMs / 60000),
      connected: !!st.authed, sent: st.sent, queued: st.queue.length, error: st.err,
    };
  }
  function checkCode(code, expected) {
    if (o.now() < st.lockUntil) return { ok: false, message: 'コードを間違えすぎました。1分待ってからやり直してください' };
    const a = Buffer.from(String(code)), b = Buffer.from(String(expected));
    if (a.length === b.length && timingSafeEqual(a, b)) { st.fails = 0; return { ok: true }; }
    if (++st.fails >= 5) { st.fails = 0; st.lockUntil = o.now() + 60000; }
    return { ok: false, message: '接続コードが違います' };
  }

  // ---- RCON ----
  const pack = (id, type, body) => {
    const b = Buffer.from(body, 'utf8');
    const buf = Buffer.alloc(14 + b.length);
    buf.writeInt32LE(10 + b.length, 0); buf.writeInt32LE(id, 4); buf.writeInt32LE(type, 8); b.copy(buf, 12);
    return buf;
  };
  let waiters = new Map();   // id -> {resolve, timer}
  function closeSock() {
    const s = st.sock; st.sock = null; st.authed = false; st.connecting = null;
    if (s) { try { s.destroy(); } catch {} }
    for (const [, w] of waiters) { clearTimeout(w.timer); w.resolve(null); }
    waiters = new Map();
  }
  const ask = (s, id, type, body, ms = 5000) => new Promise((resolve) => {
    const timer = setTimeout(() => { waiters.delete(id); resolve(null); }, ms);
    waiters.set(id, { resolve, timer });
    try { s.write(pack(id, type, body)); } catch { clearTimeout(timer); waiters.delete(id); resolve(null); }
  });
  function connect() {
    if (st.authed && st.sock) return Promise.resolve(true);
    if (st.connecting) return st.connecting;
    if (!cfg.password) { st.err = 'RCONのパスワードが設定されていません'; return Promise.resolve(false); }
    st.connecting = new Promise((resolve) => {
      const s = net.connect({ host: cfg.host, port: cfg.port });
      st.sock = s;
      let buf = Buffer.alloc(0), done = false;
      const fin = (ok, why = '') => { if (done) return; done = true; clearTimeout(t); if (!ok) { st.err = why; closeSock(); } st.connecting = null; o.onChange(); resolve(ok); };
      const t = setTimeout(() => fin(false, 'サーバーに接続できません(時間切れ)'), 6000);
      s.setNoDelay(true);
      s.on('error', (e) => fin(false, e.code === 'ECONNREFUSED' ? 'サーバーに接続できません(RCONが有効か、ポート番号を確認してください)' : `接続エラー: ${e.code || e.message}`));
      s.on('close', () => { if (st.sock === s) { const was = st.authed; closeSock(); if (was) o.log('Minecraft: サーバーとの接続が切れました'); o.onChange(); } fin(false, st.err || 'サーバーとの接続が切れました'); });
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 4) {
          const len = buf.readInt32LE(0);
          if (len < 10 || len > 8192) { s.destroy(); return; }
          if (buf.length < 4 + len) break;
          const id = buf.readInt32LE(4), type = buf.readInt32LE(8), body = buf.toString('utf8', 12, 4 + len - 2);
          buf = buf.subarray(4 + len);
          const w = waiters.get(id);
          if (w && !(type === 0 && id === 1)) { clearTimeout(w.timer); waiters.delete(id); w.resolve({ id, type, body }); }
          else if (id === -1 && waiters.has(1)) { const w1 = waiters.get(1); clearTimeout(w1.timer); waiters.delete(1); w1.resolve({ id: -1, type, body }); }
        }
      });
      s.on('connect', async () => {
        const r = await ask(s, 1, 3, cfg.password);
        if (!r) return fin(false, 'サーバーから返事がありません(RCONのポートか確認してください)');
        if (r.id === -1) return fin(false, 'RCONのパスワードが違います');
        st.authed = true; st.err = '';
        o.log(`Minecraft: ${cfg.host}:${cfg.port} に接続しました`);
        fin(true);
      });
    });
    return st.connecting;
  }
  let nextId = 2;
  async function rcon(cmd) {
    if (!(await connect())) return null;
    const id = (nextId = nextId >= 1e9 ? 2 : nextId + 1);
    return ask(st.sock, id, 2, cmd);
  }

  // ---- 設定・有効化 ----
  function setConfig(code, expected, c = {}) {
    const k = checkCode(code, expected);
    if (!k.ok) return k;
    const host = String(c.host || '127.0.0.1').trim();
    if (!HOST_RE.test(host)) return res(false, 'ホスト名が正しくありません');
    cfg.host = host;
    cfg.port = clampInt(c.port || 25575, 1, 65535);
    cfg.gapMs = clampInt(c.gapMs ?? 250, 0, 10000);
    if (typeof c.password === 'string' && c.password) cfg.password = c.password.slice(0, 200);
    closeSock(); st.err = '';
    o.onChange();
    return res(true, `設定を受け取りました(${cfg.host}:${cfg.port})`);
  }
  function disarm(reason = '') {
    if (!st.armedBy && !st.queue.length) return;
    clearTimeout(st.timer); st.armedBy = null; st.armedAt = 0; st.gen++; st.queue.length = 0;
    closeSock();
    o.log(`Minecraft連携を無効にしました${reason ? '(' + reason + ')' : ''}`);
    o.onChange();
  }
  function arm(who, code, expected) {
    if (!cfg.password) return res(false, '先にRCONのパスワードを「設定を渡す」で渡してください');
    const k = checkCode(code, expected);
    if (!k.ok) return k;
    clearTimeout(st.timer);
    st.armedBy = who; st.armedAt = o.now(); st.timer = setTimeout(() => disarm('時間切れ'), o.armMs); st.timer.unref?.();
    o.log('Minecraft連携を有効にしました');
    o.onChange();
    return res(true, `有効にしました(${Math.round(o.armMs / 60000)}分後に自動で無効になります)`);
  }
  async function test(code, expected) {
    const k = checkCode(code, expected);
    if (!k.ok) return k;
    if (!cfg.password) return res(false, '先にRCONのパスワードを「設定を渡す」で渡してください');
    st.authed = false; closeSock();
    const ok = await connect();
    if (!ok) return res(false, st.err || '接続できませんでした');
    const r = await rcon('say [ギフト連動] 接続テスト');
    closeSock(); o.onChange();   // テストのあとは切る(有効にしたときに、あらためてつなぐ)
    return res(!!r, r ? 'つながりました(ゲーム内に「接続テスト」と出ます)' : 'つながりましたが、コマンドの返事がありません');
  }

  // ---- コマンドの送信 ----
  async function pump() {
    if (st.busy) return;
    st.busy = true;
    const gen = st.gen;
    try {
      while (st.queue.length && gen === st.gen && st.armedBy) {
        const { cmd, why } = st.queue.shift();
        const r = await rcon(cmd);
        if (r) { st.sent++; o.log(`Minecraft ▶ /${cmd}${why ? '  (' + why + ')' : ''}`); }
        else o.log(`Minecraft: 送れませんでした(${st.err || '返事なし'}): /${cmd}`);
        o.onChange();
        if (st.queue.length && cfg.gapMs) await new Promise((f) => setTimeout(f, cfg.gapMs));
      }
    } finally { st.busy = false; }
  }
  // who: 送ってきたページ。有効にしたページからの依頼だけ受け付けます
  function run(who, templates, vars, why = '') {
    if (!st.armedBy) return { ok: false, message: 'Minecraft連携が有効ではありません' };
    if (st.armedBy !== who) return { ok: false, message: '有効にしたページからだけ送れます' };
    const list = (Array.isArray(templates) ? templates : []).slice(0, 10);
    let n = 0;
    for (const t of list) {
      const cmd = buildCommand(t, vars);
      const bad = checkCommand(cmd);
      if (bad) { o.log(`Minecraft: 送りません(${bad}): ${String(t).slice(0, 60)}`); continue; }
      if (st.queue.length >= 60) { o.log('Minecraft: 待ちが多すぎるため、残りは送りません'); break; }
      st.queue.push({ cmd, why: String(why).slice(0, 40) }); n++;
    }
    if (n) pump();
    return { ok: true, queued: n };
  }
  return { state, setConfig, arm, disarm, test, run, isArmedBy: (w) => st.armedBy === w };
}
