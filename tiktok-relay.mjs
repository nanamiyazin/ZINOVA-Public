// TikTok LIVE のギフトを、ブラウザの「ギフト連動ライブ演出」ページへ渡す中継プログラム。
// 使い方: node tiktok-relay.mjs [TikTokのユーザーID]
//   ・ID を付けて起動すると、そのIDに自動で接続します。
//   ・付けない場合は、ページの「接続」ボタンで送られてきたIDに接続します。
// 環境変数: PORT(既定 8765) / HOST(既定 127.0.0.1)

import { WebSocketServer, WebSocket as WsClient } from 'ws';
import { createServer, request as httpRequest } from 'node:http';
let gtaWin = 0, gtaCount = 0;
// GTAのスクリプトの受け取り口: 既定は 6721(gta フォルダの ZinovaGta.cs)。STEのMOD(6720)に送りたいときは、環境変数 GTA_PORT か gta-port.txt に番号を書く
const GTA_PORT = (() => { let p = Number(process.env.GTA_PORT) || 0; if (!p) { try { p = Number(readFileSync(new URL('./gta-port.txt', import.meta.url), 'utf8').split(/\r?\n/)[0].trim()) || 0; } catch { /* なし */ } } return p >= 1024 && p <= 65535 ? p : 6721; })();
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, readFileSync, mkdirSync, readdirSync, statSync, createReadStream, createWriteStream, renameSync, unlinkSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPavlok } from './pavlok.mjs';
import { createMc } from './mc.mjs';
import { createMcServer } from './mcserver.mjs';
import { createSteStore } from './ste.mjs';
import { createHotkey } from './hotkey.mjs';
import { createSteMobile } from './stemobile.mjs';
import { createMonitor } from './monitor.mjs';
import { createInterface } from 'node:readline';

const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || '127.0.0.1';
const ARGS = process.argv.slice(2);
const CLI_ID = (ARGS.find((a) => !a.startsWith('--')) || process.env.TIKTOK_ID || '').replace(/^@/, '');
const OPEN_PAGE = ARGS.includes('--open') || process.env.OPEN_PAGE === '1';
// ページは、タブやブックマークバーのない「アプリ表示」の専用ウィンドウで開きます(画面を広く使えます)。Chrome / Edge が見つからないときは、普段のブラウザで開きます。ZINOVA_APP_WINDOW=0 で、普通に開く
function openGiftPage(f, onErr) {
  const plain = () => {
    const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', f]]
      : process.platform === 'darwin' ? ['open', [f]] : ['xdg-open', [f]];
    const c = spawn(cmd, args, { stdio: 'ignore', detached: true }); c.on('error', onErr); c.unref();
  };
  try {
    if (process.env.ZINOVA_APP_WINDOW !== '0') {
      const url = pathToFileURL(f).href, E = process.env, c = [];
      // 窓の大きさは、ブラウザが前回の大きさを覚えているので、指定しない(毎回決めた大きさに戻らないように)。固定したいときだけ、環境変数 ZINOVA_WINDOW_SIZE=1600,1000 のように「横,縦」で指定する
      const sz = /^\d{3,4}[,x]\d{3,4}$/.test(E.ZINOVA_WINDOW_SIZE || '') ? E.ZINOVA_WINDOW_SIZE.replace('x', ',') : '', appArgs = sz ? ['--app=' + url, '--window-size=' + sz] : ['--app=' + url];
      // 使うブラウザ: 環境変数 ZINOVA_BROWSER か、同じフォルダの browser.txt に「brave」「chrome」「edge」(または exe のパス)と書くと、それを使う。なければ Chrome → Edge → Brave の順
      let want = String(E.ZINOVA_BROWSER || '').trim();
      if (!want) { try { want = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'browser.txt'), 'utf8').split(/\r?\n/)[0].trim(); } catch { /* なし */ } }
      const lw = want.toLowerCase(), pf = [E.ProgramFiles, E['ProgramFiles(x86)'], E.LOCALAPPDATA].filter(Boolean);
      const W = {
        chrome: pf.map((b) => path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe')),
        edge: [E['ProgramFiles(x86)'], E.ProgramFiles].filter(Boolean).map((b) => path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
        brave: pf.map((b) => path.join(b, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')),
      }, M = { chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave Browser' };
      const order = W[lw] ? [lw, 'chrome', 'edge', 'brave'] : ['chrome', 'edge', 'brave'];
      if (process.platform === 'win32') {
        if (want && !W[lw] && /\.exe$/i.test(want) && existsSync(want)) c.push(want);
        for (const n of order) c.push(...W[n]);
        const exe = c.find((x) => existsSync(x));
        if (exe) { const k = spawn(exe, appArgs, { stdio: 'ignore', detached: true }); k.on('error', plain); k.unref(); return 'app'; }
      } else if (process.platform === 'darwin') {
        for (const n of order.map((x) => M[x])) if (existsSync(`/Applications/${n}.app`)) {
          const k = spawn('open', ['-na', n, '--args', ...appArgs], { stdio: 'ignore', detached: true }); k.on('error', plain); k.unref(); return 'app';
        }
      }
    }
  } catch {}
  plain(); return 'plain';
}
// 「--open-page」: 中継は起動せず、ページだけを開いて終わります(ZINOVA.vbs / start-windows.bat が、すでに動いているときに使います)
if (ARGS.includes('--open-page')) {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gift-live.html');
  let n = 0;
  try {   // すでに開いているなら、開かない
    const r = await new Promise((ok, ng) => { const q = httpRequest({ host: '127.0.0.1', port: PORT, path: '/__pages', timeout: 1500 }, (rs) => { let b = ''; rs.on('data', (d) => (b += d)); rs.on('end', () => ok(b)); }); q.on('error', ng); q.on('timeout', () => { q.destroy(); ng(new Error('timeout')); }); q.end(); });
    n = Number(JSON.parse(r).n) || 0;
  } catch { /* 聞けなかったら、開く */ }
  if (n === 0 && existsSync(f)) openGiftPage(f, () => {});
  setTimeout(() => process.exit(0), 600);
  await new Promise(() => {});
}
const ID_RE = /^[A-Za-z0-9._]{1,40}$/;

const lib = await import('tiktok-live-connector');
const Conn = lib.TikTokLiveConnection || lib.WebcastPushConnection;
let LIB_VER = '?';
try { LIB_VER = JSON.parse(readFileSync(new URL('./node_modules/tiktok-live-connector/package.json', import.meta.url), 'utf8')).version; } catch {}
// 任意: Euler Stream のAPIキー(euler-key.txt に1行で入れるか、環境変数 EULER_API_KEY)。接続が不安定なときの対策
let SIGN_KEY = process.env.EULER_API_KEY || '';
try { if (!SIGN_KEY) SIGN_KEY = readFileSync(new URL('./euler-key.txt', import.meta.url), 'utf8').trim(); } catch {}
console.log(`tiktok-live-connector ${LIB_VER}${SIGN_KEY ? '(APIキーあり)' : ''}`);
if (!Conn) {
  console.error('tiktok-live-connector を読み込めませんでした。npm install をやり直してください。');
  process.exit(1);
}

// ---------- Pavlok(任意)----------
// 環境変数: PAVLOK_API_KEY(必須) / PAVLOK_MAX_VALUE(zapの上限・既定100) / PAVLOK_COOLDOWN_SEC(既定0)
//           PAVLOK_ARM_MINUTES(有効にしてから自動で無効になるまで・既定0=自動解除なし)
//           PAVLOK_CODE(接続コード。未指定なら起動のたびにランダム) / PAVLOK_API_URL(APIのURLを変えたいとき)
const PV_CODE = process.env.PAVLOK_CODE || randomBytes(3).toString('hex').toUpperCase();
// サーバーの起動・停止用の接続コード確認(5回続けて違うと1分間ロック)
let codeFails = 0, codeLock = 0;
function codeOk(code) {
  if (Date.now() < codeLock) return false;
  const x = Buffer.from(String(code)), y = Buffer.from(PV_CODE);
  if (x.length === y.length && timingSafeEqual(x, y)) { codeFails = 0; return true; }
  if (++codeFails >= 5) { codeFails = 0; codeLock = Date.now() + 60000; }
  return false;
}
// ---------- オーバーレイ設定の預かり(短いリンク用)----------
// ページが「リンクに入れる設定」を預けておくと、リンクには短い番号(k)だけを入れれば済みます。保存先: overlay-cfg.json
const OV_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'overlay-cfg.json');
const OV = new Map();   // "k.only" → { d: 設定(JSON文字列), t: 更新時刻 }
try { for (const [k, v] of Object.entries(JSON.parse(readFileSync(OV_FILE, 'utf8')))) if (v && typeof v.d === 'string') OV.set(k, v); } catch { /* まだ無い */ }
let ovTimer = null;
const ovFlush = () => { clearTimeout(ovTimer); ovTimer = setTimeout(() => { try { writeFileSync(OV_FILE, JSON.stringify(Object.fromEntries(OV))); } catch { /* 書けなくても続ける */ } }, 600); };
const OV_K = /^[A-Za-z0-9]{6,16}$/, OV_ONLY = /^[A-Za-z0-9-]{0,16}$/, OV_MAX = 24_000_000, OV_KEEP = 300;
const numEnv = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' && Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : d);

const log = (...a) => console.log(new Date().toLocaleTimeString('ja-JP'), ...a);
let AUTO = true;   // 自動接続(TikTokにつながらないとき・切れたときに、自動でつなぎ直す)。ページの「自動接続」のスイッチで切りかえる
const rooms = new Map(); // uniqueId -> { id, conn, clients, gifts, status, retry, tries, idleTimer }

// ---------- データの整え方 ----------
function pickUrl(v) {
  if (!v) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return pickUrl(v[0]);
  const l = v.urlList || v.url_list || v.urls;
  if (Array.isArray(l) && l.length) return pickUrl(l[0]);
  if (v.url) return pickUrl(v.url);
  return '';
}

// 送った人のアイコン(プロフィール画像)のURLを探す
function avatarOf(data) {
  const u = data?.user || {};
  const c = [data?.profilePictureUrl, u.profilePictureUrl, u.profilePicture, u.avatarThumb, u.avatarMedium, u.avatarLarger, data?.profilePicture];
  for (const v of c) { const r = pickUrl(v); if (r) return r; }
  return '';
}

function normGift(data) {
  const d = data.giftDetails || data.gift || {};
  const name = data.giftName ?? d.giftName ?? d.name;
  if (!name) return null;
  const type = data.giftType ?? d.giftType;
  const end = data.repeatEnd;
  // 連打できるギフトは、連打が終わったときの1回だけ通知します(途中経過は無視)
  if (type === 1 && (end === false || end === 0)) return null;
  const user = data.user || {};
  return {
    type: 'gift',
    giftName: String(name),
    giftId: data.giftId ?? d.id ?? null,
    diamondCount: Number(data.diamondCount ?? d.diamondCount ?? d.diamond_count ?? 0) || 0,
    repeatCount: Number(data.repeatCount) || 1,
    nickname: String(data.nickname ?? user.nickname ?? data.uniqueId ?? user.uniqueId ?? 'guest'),
    avatar: avatarOf(data),
    giftImage: pickUrl(data.giftPictureUrl ?? d.giftPictureUrl ?? d.giftImage ?? d.image ?? d.icon),
  };
}

function normGiftList(arr) {
  const seen = new Set();
  const out = [];
  for (const g of arr || []) {
    const name = g?.name ?? g?.giftName ?? g?.describe;
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      name: String(name),
      diamondCount: Number(g.diamond_count ?? g.diamondCount ?? g.coins ?? 0) || 0,
      image: pickUrl(g.image ?? g.icon ?? g.giftImage ?? g.giftPictureUrl),
    });
  }
  return out;
}

// ---------- ページへの送信 ----------
function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj) {
  for (const ws of room.clients) send(ws, obj);
}
function setStatus(room, state, message) {
  room.status = { type: 'status', state, message };
  log(`[@${room.id}] ${message}`);
  broadcast(room, room.status);
}

// ---------- TikTokとの接続 ----------
// ギフト一覧: ライブラリの版によって取り方が違うので、いくつかの方法を順に試します
function extractGifts(r) {
  if (!r) return [];
  if (Array.isArray(r)) return r;
  if (r instanceof Map) return [...r.values()];
  for (const k of ['gifts', 'availableGifts', 'giftList', 'data', 'list']) {
    const v = r[k];
    if (Array.isArray(v) && v.length) return v;
    if (v && typeof v === 'object') { const x = extractGifts(v); if (x.length) return x; }
  }
  if (typeof r === 'object') {
    const vals = Object.values(r).filter((v) => v && typeof v === 'object');
    if (vals.length > 5 && vals.every((v) => v.name || v.giftName || v.describe)) return vals;
  }
  return [];
}
async function fetchGifts(room) {
  const c = room.conn;
  if (!c) return;
  const sources = [
    ['connect()の結果', () => room.state?.availableGifts ?? room.state],
    ['availableGifts', () => c.availableGifts],
    ['fetchAvailableGifts', () => c.fetchAvailableGifts?.()],
    ['getAvailableGifts', () => c.getAvailableGifts?.()],
    ['webClient.fetchGiftList', () => c.webClient?.fetchGiftList?.()],
    ['webClient.fetchAvailableGifts', () => c.webClient?.fetchAvailableGifts?.()],
  ];
  const notes = [];
  for (const [label, fn] of sources) {
    try {
      const r = await fn();
      const arr = extractGifts(r);
      if (arr.length) {
        room.gifts = normGiftList(arr);
        if (room.gifts.length) {
          log(`[@${room.id}] ギフト一覧 ${room.gifts.length} 件を取得しました(方法: ${label})`);
          broadcast(room, { type: 'giftList', gifts: room.gifts });
          return;
        }
      }
      notes.push(`${label}: ${r === undefined ? '未対応' : '0件(' + (typeof r === 'object' && r ? Object.keys(r).slice(0, 6).join(',') : typeof r) + ')'}`);
    } catch (e) {
      notes.push(`${label}: エラー ${e?.message || e}`);
    }
  }
  log(`[@${room.id}] ギフト一覧を取得できませんでした → ${notes.join(' / ')}`);
  log(`[@${room.id}] (届いたギフトは、届いたときに一覧へ自動で追加されます)`);
}

function scheduleRetry(room, minWait = 0) {
  if (room.clients.size === 0 && !CLI_ID) return;
  if (!AUTO) {   // 自動接続がオフのときは、つなぎ直さない(ページの「接続」ボタンを押したときだけ接続する)
    clearTimeout(room.retry);
    const base = String(room.status?.message || '').replace(/(\s*\(自動接続オフ.*)$/, '');
    setStatus(room, 'error', `${base} (自動接続オフ: 「接続」ボタンで接続できます)`);
    return;
  }
  clearTimeout(room.retry);
  room.tries += 1;
  const wait = Math.max(minWait, Math.min(15000 * 2 ** (room.tries - 1), 300000));   // 15秒 → 30秒 → 1分 → 2分 → 4分 → 5分(以降は5分おき)。失敗のたびにAPIキーの回数を使うので、だんだん間をあける   // 10秒 → 20秒 → 30秒(以降は30秒おき)。配信が始まったら、すぐ自動でつながるように   // 速すぎる再接続は制限される(レート制限)ため、少し長めに待つ
  setStatus(room, 'connecting', `${Math.round(wait / 1000)}秒後に再接続します`);
  room.retry = setTimeout(() => startRoom(room), wait);
}

// ギフト・いいね・フォローの受け取り(TikTokへ直接つなぐときも、TikFinity経由のときも、同じ処理を使う)
const RECENT_GIFTS = new Map();
function onGiftEv(room, data, opt = {}) {
  const g = normGift(data);
  if (!g) return;
  log(`[@${room.id}] ギフト${opt.fake ? '(ライブと同じ流れのテスト' + (opt.counted ? '・集計に数える' : '') + ')' : ''}: ${g.nickname} → ${g.giftName} ×${g.repeatCount} (ID ${g.giftId ?? 'なし'})`);
  if (opt.fake && !opt.counted) g.test = true;   // 集計に数えないテスト(ページ側が、コインに数えない)
  // TikFinityなどが、同じギフトを「日本語の名前」と「英語の名前」の2つで続けて送ってくることがある。同じ人・同じID・同じ個数で、名前だけ違うものが1秒以内に届いたら、2つめは捨てる(1回だけ処理)
  if (!opt.fake && g.giftId != null && g.giftId !== '') {
    const now = Date.now(), dk = `${room.id}|${g.nickname}|${g.giftId}|${g.repeatCount}`, pv0 = RECENT_GIFTS.get(dk);
    if (pv0 && pv0.name !== g.giftName && now - pv0.t < 1000) { log(`  └ 同じID(${g.giftId})の別の名前のため、1回だけ処理します(「${g.giftName}」は処理しません)`); return; }
    RECENT_GIFTS.set(dk, { name: g.giftName, t: now });
    for (const [k, v] of RECENT_GIFTS) if (now - v.t > 20000) RECENT_GIFTS.delete(k);
  }
  g.seed = Math.random().toString(36).slice(2, 12);   // ガチャ結果をページとOBSで同じにするための乱数の種
  broadcast(room, g);
  pv.onGift(g).catch(() => {});
}
function onLikeEv(room, data) {   // いいね: 押した人ごとの数をページに渡す(ログは多くなるので出しません)
  const n = Math.floor(Number(data?.likeCount ?? data?.likes ?? data?.count ?? data?.like_count ?? 0));
  if (!room._likeLog || room._likeLog < 3) { room._likeLog = (room._likeLog || 0) + 1; try { log(`[@${room.id}] いいね受信(${room._likeLog}件目): ${JSON.stringify(data).slice(0, 300)} → ${n}`); } catch {} }   // 最初の3件だけ、届いた形をログに出す(表示されないとき、原因を調べるため)
  if (!(n > 0)) return;
  // いいねの数は、中継がまとめて数える(ページごとに数えると、ページを開いた時刻でずれて、いいねガチャが画面ごとに発動したりしなかったりする)
  const nick = String(data.nickname ?? data.uniqueId ?? '?'), add = Math.min(n, 1000);
  room.likes ||= new Map(); room.likeTotal ||= 0;
  const uNow = (room.likes.get(nick) || 0) + add;
  room.likes.set(nick, uNow); room.likeTotal += add;
  broadcast(room, { type: 'like', uniqueId: String(data.uniqueId ?? ''), nickname: nick, avatar: avatarOf(data), likeCount: add, uLikes: uNow, tLikes: room.likeTotal });
}
function likeState(room) {   // あとからつないだページ(OBSの読み込み直しなど)に、いまの数を渡す
  const top = [...(room.likes || new Map()).entries()].sort((a, b) => b[1] - a[1]).slice(0, 100);
  return { type: 'likeState', likes: Object.fromEntries(top), total: room.likeTotal || 0 };
}
function onChatEv(room, data) {   // コメント: ページへ流す(「決めた言葉と同じコメント」で発動するトリガー用)
  const text = String(data?.comment ?? data?.text ?? data?.message ?? data?.content ?? '').slice(0, 300);
  if (!text) return;
  const mid = data?.msgId ? String(data.msgId) : '';
  if (mid) {   // 同じコメントが2回届いても、1回だけ流す
    const seen = room.chatIds || (room.chatIds = new Set());
    if (seen.has(mid)) return;
    seen.add(mid);
    if (seen.size > 300) seen.delete(seen.values().next().value);
  }
  broadcast(room, { type: 'comment', uniqueId: String(data?.uniqueId ?? ''), nickname: String(data?.nickname ?? data?.uniqueId ?? '?'), text, follow: Math.max(0, Number(data?.followRole ?? data?.followInfo?.followStatus ?? (data?.isFollower ? 1 : 0)) || 0), mod: !!(data?.isModerator), sub: !!(data?.isSubscriber) });   // follow: 0=フォローしていない / 1=フォロワー / 2=相互フォロー(読み上げの「フォロワー」用)
}
function onFollowEv(room, data) {   // 新規フォロワー: ステータスバーの人数を増やす
  broadcast(room, { type: 'follow', uniqueId: String(data?.uniqueId ?? ''), nickname: String(data?.nickname ?? data?.uniqueId ?? '?'), avatar: avatarOf(data) });
}

// TikFinity(デスクトップアプリ)経由: TikFinityが持っている WebSocket(既定 ws://127.0.0.1:21213/)に、こちらからつないで、届くイベントを受け取る。
// 形式は {event, data}。data は TikTok-Live-Connector と同じ形(giftName・diamondCount・repeatCount・nickname・uniqueId など)
function startTikfinity(room) {
  const url = room.tfUrl || 'ws://127.0.0.1:21213/';
  setStatus(room, 'connecting', `TikFinityに接続中…(${url})`);
  let ws;
  try { ws = new WsClient(url); } catch (e) {
    setStatus(room, 'error', `TikFinityのURLが正しくありません: ${e?.message || e}`);
    return;
  }
  const adapter = { disconnect: () => { try { ws.close(); } catch {} } };
  room.conn = adapter;
  const t0 = Date.now();
  let opened = false;
  ws.on('open', () => {
    if (room.conn !== adapter) return;
    opened = true;
    room.tries = 0;
    room.tfLive = null;   // つないだだけでは、まだ「TikTokの配信中」とは見なさない(TikFinityから配信のイベントが届くか、配信中の知らせが来たら、配信中にする)
    broadcast(room, { type: 'tfLive', isLive: null });
    setStatus(room, 'connected', 'TikFinityに接続しました(TikTokの配信につながっているかは、TikFinityの画面で確認してください)');
  });
  const tfMsgs = new Set(), tfStreak = new Map();
  const seen = new Map();   // イベントの種類ごとに、最初の数件だけ中身をログに出す(形式が違っていたときに原因が分かるように)
  ws.on('message', (buf) => {
    let m;
    const raw = String(buf);
    try { m = JSON.parse(raw); } catch { log(`[@${room.id}] TikFinity 受信(JSONではありません): ${raw.slice(0, 200)}`); return; }
    if (Array.isArray(m)) m = { event: m[0], data: m[1] };
    let d = m?.data ?? m?.payload ?? m;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch {} }
    const ev = String(m?.event ?? m?.type ?? m?.eventName ?? '').toLowerCase();
    const n = (seen.get(ev) || 0) + 1;
    seen.set(ev, n);
    if (n <= 3) log(`[@${room.id}] TikFinity 受信(${ev || '種類なし'} ${n}件目): ${raw.slice(0, 300)}`);
    if (!d || typeof d !== 'object') return;
    if (room.tfLive === null && ev !== 'config' && ev !== 'livestatuschange') { room.tfLive = true; broadcast(room, { type: 'tfLive', isLive: true }); }   // 視聴者数・コメント・ギフトなどが届いた = TikTokにつながっている
    if (ev === 'livestatuschange') {   // TikFinityが「TikTokの配信につながっているか」を知らせてくるイベント(isLive が true/false)
      if (typeof d.isLive === 'boolean') { room.tfLive = d.isLive; broadcast(room, { type: 'tfLive', isLive: d.isLive }); }   // 画面の文言は変えず、経過時間のカウントだけに使う
      return;
    }
    if (ev.includes('gift')) {
      // 名前の付け方が違っても読めるように、よくある別名を補う
      const u = d.user || {};
      const g = { ...d };
      g.giftName ??= d.gift_name ?? d.giftname ?? d.gift?.name ?? d.gift?.giftName ?? d.name;
      g.diamondCount ??= d.diamond_count ?? d.diamonds ?? d.coins ?? d.giftDetails?.diamondCount;
      g.repeatCount ??= d.repeat_count ?? d.count ?? d.amount ?? d.comboCount ?? 1;
      g.nickname ??= d.userNickname ?? d.username ?? u.nickname ?? u.nickName;
      g.uniqueId ??= d.userId ?? d.user_id ?? u.uniqueId;
      if (!g.giftName) { log(`[@${room.id}] TikFinityのギフトから、ギフト名を読み取れませんでした(上のログの形式を教えてください)`); return; }
      // TikFinityは、連打できるギフト(バラなど)を、repeatCount が 1,2,3…と増えながら何回も送ってくる。最後の通知(repeatEnd)が届かないことがよくあるため、
      // 「前回から増えた分だけ、届いたその場で」発動する(最後の通知を待たない)。同じ通知が2回届いても、二重に発動しない
      const rc = Math.max(1, Number(g.repeatCount) || 1);
      const user = String(g.uniqueId ?? g.userId ?? g.nickname ?? '');
      const mid = g.msgId ? String(g.msgId) : '';
      const nowT = Date.now();
      let amount = rc;
      if (mid) {
        if (tfMsgs.has(mid)) return;
        tfMsgs.add(mid);
        if (tfMsgs.size > 500) tfMsgs.delete(tfMsgs.values().next().value);
      }
      if (Number(g.giftType) === 1) {
        const key = `${user}_${g.giftId ?? g.giftName}`;
        const cur = tfStreak.get(key);
        const ended = !!g.repeatEnd;
        let base = cur ? cur.c : 0, skip = false;
        if (!cur || cur.end || nowT - cur.t > 8000) {
          if (!mid && cur && rc === cur.c && nowT - cur.t < 1500) skip = true;   // 同じ通知の重複
          base = 0;
        } else if (rc < cur.c) {
          if (nowT - cur.t > 1500) base = 0; else skip = true;
        }
        amount = rc - base;
        if (amount <= 0) skip = true;
        if (cur && skip && ended) cur.end = true;
        if (skip) return;
        tfStreak.set(key, { c: Math.max(rc, base === 0 ? rc : cur.c), t: nowT, end: ended });
        if (tfStreak.size > 300) tfStreak.delete(tfStreak.keys().next().value);
      }
      g.repeatCount = amount;
      g.giftType = 0;   // 上で数え直したので、ライブラリ用の「連打の途中は無視する」処理は使わない
      onGiftEv(room, g);
    }
    else if (ev.includes('like')) onLikeEv(room, d);
    else if (ev.includes('follow')) onFollowEv(room, d);
    else if (ev.includes('chat') || ev.includes('comment')) onChatEv(room, d);
  });
  ws.on('error', (e) => log(`[@${room.id}] TikFinity エラー: ${e?.message || e}`));
  ws.on('close', () => {
    if (room.conn !== adapter) return;
    const sec = Math.round((Date.now() - t0) / 1000);
    log(`[@${room.id}] TikFinityとの接続が切れました(${sec}秒)`);
    setStatus(room, 'error', opened ? 'TikFinityとの接続が切れました' : 'TikFinityにつながりません(TikFinityのデスクトップアプリが起動しているか、URLとポート番号が合っているか確認してください)');
    scheduleRetry(room);
  });
}

async function startRoom(room) {
  room.starting = true;
  try { await startRoom2(room); } finally { room.starting = false; }
}
async function startRoom2(room) {
  if (room.src === 'tikfinity') { try { room.conn?.disconnect?.(); } catch {} return startTikfinity(room); }
  try { room.conn?.disconnect?.(); } catch {}
  const opts = {};   // (ギフト一覧は、接続のあとで別に取得します。接続時の取得を有効にすると、それが失敗しただけで接続できなくなることがあるため)新しいライブラリは、オプション(空でも)を渡さないと起動時にエラーになります
  if (SIGN_KEY) opts.signApiKey = SIGN_KEY;   // Euler Stream のAPIキー(任意)。無料の共用枠だと、混んでいるとき接続できないことがあります
  let conn;
  try { conn = new Conn(room.id, opts); } catch (e) { conn = new Conn(room.id, {}); log(`[@${room.id}] 接続オプションを使えませんでした: ${e?.message || e}`); }
  room.conn = conn;
  room.tfLive = undefined;   // 直接つなぐときは、TikFinityの配信状態は使わない
  const t0 = Date.now();
  conn.on('gift', (data) => onGiftEv(room, data));
  conn.on('like', (data) => onLikeEv(room, data));
  conn.on('follow', (data) => onFollowEv(room, data));
  conn.on('chat', (data) => onChatEv(room, data));
  conn.on('connected', () => log(`[@${room.id}] 接続しました(ライブラリ ${LIB_VER})`));
  conn.on('streamEnd', (a) => { room.ended = true; log(`[@${room.id}] 配信が終了しました(${a?.action ?? a ?? ''})`); });
  conn.on('disconnected', (reason) => {
    if (room.conn !== conn) return;
    const sec = Math.round((Date.now() - t0) / 1000);
    log(`[@${room.id}] 切断されました(接続から ${sec} 秒 / 理由: ${reason?.message || reason || '不明'})`);
    setStatus(room, 'error', room.ended ? '配信が終了しました' : `TikTokから切断されました(${sec}秒で)`);
    scheduleRetry(room);
  });
  conn.on('error', (e) => log(`[@${room.id}] エラー: ${e?.info || ''} ${e?.exception?.message || e?.message || e}`));
  setStatus(room, 'connecting', 'TikTok LIVEに接続中…');
  try {
    room.state = await conn.connect();
    // 配信していないのに「接続」と出ないよう、本当に配信中かをもう一度確かめる(確かめられないときは、そのまま進めます)
    let offline = false, why = '';
    try {
      let live;
      if (typeof conn.fetchIsLive === 'function') { try { live = await conn.fetchIsLive(); } catch (e) { live = undefined; } }
      const rs = room.state?.roomInfo?.status ?? room.state?.roomInfo?.data?.status;
      log(`[@${room.id}] 配信中の確認: fetchIsLive=${live} / roomInfo.status=${rs}`);
      // 2つの確認が食い違うとき(片方が「配信中」)は、つながったものとして進めます(誤って「配信なし」と判断して、再接続をくり返さないため)
      if (live === false && rs !== 2) { offline = true; why = `fetchIsLive=false / status=${rs}`; }
      else if ((rs === 4 || rs === 3) && live !== true) { offline = true; why = `roomInfo.status=${rs}`; }
    } catch (e) { log(`[@${room.id}] 配信中かどうかの確認はできませんでした: ${e?.message || e}`); }
    if (offline) {
      log(`[@${room.id}] 配信中ではないため、接続を取り消します(${why})`);
      if (room.conn === conn) room.conn = null;   // 先に外して、切断の知らせで二重に処理されないようにする
      try { conn.disconnect?.(); } catch {}
      setStatus(room, 'error', '配信中ではありません(配信を始めると、自動でつながります)');
      scheduleRetry(room);
      return;
    }
    room.tries = 0; room.ended = false;
    setStatus(room, 'connected', 'TikTok LIVEに接続しました(配信中)');
    fetchGifts(room);
  } catch (e) {
    const msg = String(e?.message || e);
    log(`[@${room.id}] 接続失敗の詳細: ${e?.exception?.message || e?.cause?.message || ''} ${e?.stack?.split('\n').slice(0, 3).join(' | ') || ''}`);
    if (/rate.?limit|429|quota|exceed|api.?key|unauthori[sz]ed|forbidden|\b40[13]\b|credit|expired/i.test(msg) || e?.name === 'SignatureRateLimitError') {
      // 無料の共用枠の回数制限(1時間あたり)。短い間隔で再試行すると、制限が解けないので、長めに待つ
      log(`[@${room.id}] APIキーの回数制限か、キーが使えない状態です(${msg.slice(0, 120)})。無料のAPIキーを euler-key.txt に入れると解消します(README参照)。10分待って再試行します`);
      setStatus(room, 'error', 'APIキーの回数制限、またはキーが使えない状態です。10分後に再試行します(キーを確認するか、eulerstream.com で新しいキーを取って euler-key.txt に入れてください)');
      scheduleRetry(room, 600000);
      return;
    }
    setStatus(room, 'error', `接続できません: ${msg}(配信中か、IDが正しいか確認してください)`);
    scheduleRetry(room);
  }
}

function getRoom(id, manual = false, src = '', tfUrl = '') {
  const key = src === 'tikfinity' ? 'tikfinity' : id;
  let room = rooms.get(key);
  if (!room) {
    room = { id, key, src: src === 'tikfinity' ? 'tikfinity' : '', tfUrl: /^wss?:\/\//i.test(tfUrl) ? tfUrl.slice(0, 200) : '', conn: null, clients: new Set(), gifts: [], status: null, retry: null, tries: 0, idleTimer: null };
    rooms.set(key, room);
    if (AUTO || manual) startRoom(room);
    else setStatus(room, 'error', '自動接続はオフです。「接続」ボタンを押すと、TikTokに接続します');
  } else if (manual && !room.starting && room.status?.state !== 'connected') {   // 「接続」ボタンが押されたら、待たずにすぐつなぐ
    clearTimeout(room.retry);
    room.tries = 0;
    startRoom(room);
  }
  if (room.src === 'tikfinity' && /^wss?:\/\//i.test(tfUrl) && tfUrl.slice(0, 200) !== room.tfUrl) {   // TikFinityのURLが変わったら、つなぎ直す
    room.tfUrl = tfUrl.slice(0, 200);
    clearTimeout(room.retry);
    room.tries = 0;
    startRoom(room);
  }
  clearTimeout(room.idleTimer);
  return room;
}

function leave(ws) {
  const room = ws._room;
  if (!room) return;
  room.clients.delete(ws);
  ws._room = null;
  if (room.clients.size === 0 && !CLI_ID) {
    // 誰もいなくなって60秒たったら、TikTokとの接続も終わらせる
    room.idleTimer = setTimeout(() => {
      if (room.clients.size) return;
      clearTimeout(room.retry);
      try { room.conn?.disconnect?.(); } catch {}
      rooms.delete(room.key || room.id);
      log(`[@${room.id}] 利用者がいないため接続を終了しました`);
    }, 60000);
  }
}

// ---------- ページとのやり取り ----------
// 再起動で起動し直されたときは、前のプログラムがポートを手放すのを少し待つ
const START_DELAY = Number(process.env.RELAY_START_DELAY_MS || 0);
if (START_DELAY > 0) await new Promise((res) => setTimeout(res, START_DELAY));
// 配信ソフト(TikTok LIVE Studioなど)の「リンク」に貼れる、短いオーバーレイのアドレスを返します
//   http://localhost:ポート/o/<キー>[/<種類>]?bg=t  → gift-live.html に、そのキーの設定を渡して返します
//   (#のついた長いリンクを使わないので、#を扱えないソフトでも使えます。接続コードは、ここからは渡しません)
const OVPAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gift-live.html');

// 起動時に、GitHub(非公開リポジトリ)から最新のページ(gift-live.html)を取ってくる。github.txt の1行目=リポジトリ名(例: name/ZINOVA-page)、2行目=読み取り専用のトークン
// GitHubからファイルを取る。トークンがあれば(非公開リポジトリ)API、なければ(公開リポジトリ)raw で取る
function ghFetch(repo, token, name) {
  if (token) return fetch(`https://api.github.com/repos/${repo}/contents/${name}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json', 'User-Agent': 'zinova-relay', 'X-GitHub-Api-Version': '2022-11-28' },
    signal: AbortSignal.timeout(15000),
  });
  return fetch(`https://raw.githubusercontent.com/${repo}/main/${name}`, { headers: { 'User-Agent': 'zinova-relay', 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000) });
}
let PAGE_NEW = '';
async function pullPage() {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), 'github.txt');
  if (!existsSync(f)) return;
  try {
    const lines = readFileSync(f, 'utf8').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const repo = lines[0] || '', token = lines[1] || '';
    if (!/^[A-Za-z0-9._-]{1,60}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) { log('github.txt の書き方が違います(1行目: リポジトリ名、2行目: トークン。公開リポジトリならトークンは不要)'); return; }
    const res = await ghFetch(repo, token, 'gift-live.html');
    if (!res.ok) { log(`GitHubから最新のページを取れませんでした(${res.status}${res.status === 401 ? ': トークンが違うか、期限切れです' : res.status === 404 ? ': リポジトリ名か、gift-live.html がありません' : ''})`); return; }
    const html = await res.text();
    if (html.length < 100000 || html.length > 8_000_000 || !/^\s*<!doctype html/i.test(html) || !html.includes('ZINOVA')) { log('GitHubのページの内容が正しくないため、更新しませんでした'); return; }
    let mine = ''; try { mine = createHash('sha256').update(readFileSync(OVPAGE)).digest('hex'); } catch {}
    if (createHash('sha256').update(html, 'utf8').digest('hex') === mine) { log('オーバーレイ用のページは、すでに最新です(GitHub)'); return; }
    if (existsSync(OVPAGE)) writeFileSync(OVPAGE.replace(/\.html$/, '.prev.html'), readFileSync(OVPAGE));
    const tmp = OVPAGE + '.tmp'; writeFileSync(tmp, html, 'utf8'); renameSync(tmp, OVPAGE);
    log('オーバーレイ用のページ(gift-live.html)を、GitHubの最新に更新しました');
    PAGE_NEW = createHash('sha256').update(html, 'utf8').digest('hex');   // つないできたページに、入れ替わったことを知らせる
  } catch (e) { log(`GitHubから最新のページを取れませんでした: ${e.name === 'TimeoutError' ? '時間切れ' : '通信できません'}`); }
}
const pagePulled = pullPage();

// GitHubに置いた中継プログラム本体(*.mjs)に、新しい版があるか調べる。あれば、ページに「更新」ボタンを出す(勝手には入れ替えない)。ボタンが押されたら入れ替える(古い版は *.prev に残す)
const CODE_FILES = ['tiktok-relay.mjs', 'pavlok.mjs', 'mc.mjs', 'mcserver.mjs', 'ste.mjs', 'hotkey.mjs', 'stemobile.mjs', 'monitor.mjs'];
let CODE_PENDING = [];   // 新しい版があるファイル名
async function fetchCodeDiff() {   // 変わっているファイルの一覧(名前と中身)。取れなかったときは null
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const f = path.join(dir, 'github.txt');
  if (!existsSync(f)) return null;
  const lines = readFileSync(f, 'utf8').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const repo = lines[0] || '', token = lines[1] || '';
  if (!/^[A-Za-z0-9._-]{1,60}\/[A-Za-z0-9._-]{1,100}$/.test(repo)) return null;
  const got = [];
  for (const name of CODE_FILES) {
    const res = await ghFetch(repo, token, name);
    if (res.status === 404) continue;   // GitHubに置いていないファイルは、そのまま使う
    if (!res.ok) return null;
    const code = await res.text();
    if (code.length < 200 || code.length > 3_000_000) return null;
    const file = path.join(dir, name);
    let mine = ''; try { mine = readFileSync(file, 'utf8'); } catch {}
    if (code !== mine) got.push({ name, file, code });
  }
  return got;
}
async function checkCode() {
  try {
    const got = await fetchCodeDiff();
    if (!got) return;
    const names = got.map((g) => g.name);
    const changed = names.join() !== CODE_PENDING.join();
    CODE_PENDING = names;
    if (names.length) { if (changed) log(`中継プログラムの新しい版があります(${names.join(', ')})。ページの「更新」ボタンで入れ替えられます`); }
    else log('中継プログラムは、すでに最新です(GitHub)');
    if (changed) toAll({ type: 'codeUpdate', files: CODE_PENDING });
  } catch (e) { log(`GitHubから最新の中継プログラムを調べられませんでした: ${e.name === 'TimeoutError' ? '時間切れ' : '通信できません'}`); }
}
async function applyCode() {   // 新しい版に入れ替える。成功したら、入れ替えたファイル名を返す(再起動はページがする)
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const got = await fetchCodeDiff();
  if (!got) throw new Error('GitHubから取れませんでした');
  if (!got.length) { CODE_PENDING = []; return []; }
  // 入れ替える前に、書き方に間違いがないか確認する(壊れた版で止まらないように)
  for (const g of got) {
    const t = path.join(dir, g.name.replace(/\.mjs$/, '.check.mjs'));
    writeFileSync(t, g.code, 'utf8');
    const r = spawnSync(process.execPath, ['--check', t], { encoding: 'utf8' });
    try { unlinkSync(t); } catch {}
    if (r.status !== 0) throw new Error(`GitHubの ${g.name} に問題があるため、更新しませんでした`);
  }
  for (const g of got) {
    if (existsSync(g.file)) writeFileSync(g.file + '.prev', readFileSync(g.file));
    const tmp = g.file + '.tmp'; writeFileSync(tmp, g.code, 'utf8'); renameSync(tmp, g.file);
  }
  CODE_PENDING = [];
  log(`中継プログラム(${got.map((g) => g.name).join(', ')})を、GitHubの最新に入れ替えました`);
  return got.map((g) => g.name);
}
pagePulled.then(() => { setTimeout(checkCode, 4000); setInterval(checkCode, 60 * 60 * 1000).unref?.(); });

// ---------- GTAのMODのログ(GTAVWebhook.log)から、送られた命令の一覧を読む ----------
// ログの「Command received - CMD: 命令名, ... Custom: 値」を数えて、どんな命令・値が使われたかを返します(GTAを入れたフォルダは、自動で探します)
function gtaLogCandidates() {
  const c = [];
  const add = (p) => { if (p) c.push(p); };
  add(process.env.GTA_LOG);
  try { const t = readFileSync(new URL('./gta-path.txt', import.meta.url), 'utf8').split(/\r?\n/)[0].trim().replace(/^"|"$/g, ''); if (t) add(/\.log$/i.test(t) ? t : path.join(t, 'GTAVWebhook.log')); } catch { /* なし */ }
  const rel = ['Steam\\steamapps\\common\\Grand Theft Auto V', 'SteamLibrary\\steamapps\\common\\Grand Theft Auto V', 'Program Files (x86)\\Steam\\steamapps\\common\\Grand Theft Auto V', 'Program Files\\Epic Games\\GTAV', 'Program Files\\Rockstar Games\\Grand Theft Auto V', 'Games\\Steam\\steamapps\\common\\Grand Theft Auto V'];
  const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, ...'CDEFG'.split('').map((d) => d + ':\\')].filter(Boolean);
  for (const base of roots) for (const rp of rel) add(path.join(base, rp, 'GTAVWebhook.log'));
  return [...new Set(c)];
}
async function readGtaLog() {
  const file = gtaLogCandidates().find((f) => { try { return existsSync(f); } catch { return false; } });
  if (!file) return { ok: false, message: 'GTAVWebhook.log が見つかりません。GTAのフォルダを、中継プログラムのフォルダの gta-path.txt に1行で書いてください(例: C:\\Program Files (x86)\\Steam\\steamapps\\common\\Grand Theft Auto V)' };
  const cmds = new Map();
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let lines = 0;
  for await (const ln of rl) {
    const i = ln.indexOf('Command received - CMD: ');
    if (i < 0) continue;
    const m = /CMD: ([^,]+), Username: .*, Custom: (.*), Extra1: (.*), Extra2: (.*)$/.exec(ln.slice(i));
    if (!m) continue;
    const name = m[1].trim();
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(name) || name === 'register_ls_npc') continue;
    lines++;
    let e = cmds.get(name); if (!e) { e = { n: 0, v: new Map() }; cmds.set(name, e); }
    e.n++;
    const v = m[2].trim().slice(0, 60); if (v && !/[\/?#\\]/.test(v)) e.v.set(v, (e.v.get(v) || 0) + 1);
  }
  const list = [...cmds.entries()].sort((a, b) => b[1].n - a[1].n).map(([c, e]) => ({ c, n: e.n, v: [...e.v.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]) }));
  log(`GTAのログを読みました(${list.length} 種類の命令 / ${lines} 件): ${file}`);
  return { ok: true, cmds: list, file };
}

// ---------- 動画(videos フォルダ) ----------
// ギフトの効果で流す動画を、videos フォルダに入れておくと、 http://localhost:8765/v/ファイル名 で配信します(OBSのオーバーレイから読めます)
const VID_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'videos');
try { mkdirSync(VID_DIR, { recursive: true }); } catch { /* 作れなくても動きます */ }
const VID_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.mkv': 'video/x-matroska', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif' };   // 画像も置けます
const VID_MAX = numEnv('VIDEO_MAX_MB', 1024) * 1048576;   // 1本あたりの上限(アップロード)
function serveVideo(req, res, u) {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  const json = (code, obj) => { res.writeHead(code, { ...cors, 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Allow-Headers': 'Range, Content-Type' }); res.end(); return; }
  if (!['GET', 'HEAD', 'POST', 'DELETE'].includes(req.method)) { res.writeHead(405, cors); res.end(); return; }
  let name = '';
  try { name = decodeURIComponent(u.pathname.slice(3)); } catch { name = ''; }
  const okName = (n) => n && !n.includes('/') && !n.includes('\\') && !n.startsWith('.') && n.length <= 150 && VID_TYPES[path.extname(n).toLowerCase()] && path.dirname(path.join(VID_DIR, n)) === VID_DIR;
  if (req.method === 'POST' || req.method === 'DELETE') {   // ギャラリーからの追加・削除(接続コードが合っているときだけ)
    if (!codeOk(String(u.searchParams.get('code') || ''))) { json(403, { ok: false, message: '接続コードが違います' }); return; }
    if (!okName(name)) { json(400, { ok: false, message: 'ファイル名か形式(mp4 / webm / mov / png / jpg など)が正しくありません' }); return; }
    if (req.method === 'DELETE') { try { unlinkSync(path.join(VID_DIR, name)); json(200, { ok: true }); } catch { json(404, { ok: false, message: '見つかりません' }); } return; }
    const len = Number(req.headers['content-length'] || 0);
    if (!len || len > VID_MAX) { json(413, { ok: false, message: `大きすぎます(上限 ${Math.round(VID_MAX / 1048576)}MB)` }); req.resume(); return; }
    const ext = path.extname(name), stem = name.slice(0, -ext.length);
    let fin = name, k = 2; while (existsSync(path.join(VID_DIR, fin))) fin = `${stem}(${k++})${ext}`;   // 同じ名前があるときは、番号をつけます
    const tmp = path.join(VID_DIR, `.up-${randomBytes(4).toString('hex')}.tmp`);
    const ws2 = createWriteStream(tmp);
    let got = 0, bad = false;
    req.on('data', (c) => { got += c.length; if (got > VID_MAX && !bad) { bad = true; req.destroy(); } });
    req.pipe(ws2);
    ws2.on('finish', () => { if (bad) { try { unlinkSync(tmp); } catch {} return; } try { renameSync(tmp, path.join(VID_DIR, fin)); log(`動画を追加しました: ${fin}`); json(200, { ok: true, name: fin }); } catch { try { unlinkSync(tmp); } catch {} json(500, { ok: false, message: '保存できませんでした' }); } });
    req.on('error', () => { try { ws2.destroy(); unlinkSync(tmp); } catch {} });
    return;
  }
  if (!name) {   // 一覧(ギャラリー・入力欄の選択肢用)
    let list = [];
    try { list = readdirSync(VID_DIR).filter((f) => VID_TYPES[path.extname(f).toLowerCase()] && !f.startsWith('.')).slice(0, 500); } catch { /* 空 */ }
    if (u.searchParams.get('info')) {
      const info = list.map((f) => { try { const s = statSync(path.join(VID_DIR, f)); return { name: f, size: s.size, mtime: s.mtimeMs }; } catch { return null; } }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
      json(200, info); return;
    }
    json(200, list); return;
  }
  const ext = path.extname(name).toLowerCase(), file = path.join(VID_DIR, name);
  if (!VID_TYPES[ext] || name.includes('/') || name.includes('\\') || name.startsWith('.') || path.dirname(file) !== VID_DIR || !existsSync(file)) { res.writeHead(404, { ...cors, 'Content-Type': 'text/plain; charset=utf-8' }); res.end('動画が見つかりません'); return; }
  const size = statSync(file).size, type = VID_TYPES[ext];
  const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1, code = 200;
  if (rg && (rg[1] || rg[2])) {
    if (rg[1]) { start = +rg[1]; if (rg[2]) end = Math.min(+rg[2], size - 1); } else { start = Math.max(0, size - +rg[2]); }
    if (start > end || start >= size) { res.writeHead(416, { ...cors, 'Content-Range': `bytes */${size}` }); res.end(); return; }
    code = 206;
  }
  const h = { ...cors, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 };
  if (code === 206) h['Content-Range'] = `bytes ${start}-${end}/${size}`;
  res.writeHead(code, h);
  if (req.method === 'HEAD') { res.end(); return; }
  const st = createReadStream(file, { start, end });
  st.on('error', () => res.destroy());
  res.on('close', () => st.destroy());
  st.pipe(res);
}
function httpHandler(req, res) {
  const head = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  try {
    const u = new URL(req.url || '/', 'http://localhost');
    if (u.pathname === '/v' || u.pathname.startsWith('/v/')) { serveVideo(req, res, u); return; }
    if (u.pathname === '/__pages') {   // いま、ページ(窓)が開いているか(自分のPCからだけ答える)。ページを2つ開かないために使う
      const ra = String(req.socket.remoteAddress || '');
      if (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ n: pageCount() })); }
      else { res.writeHead(403); res.end(); }
      return;
    }
    if (u.pathname === '/gtadeath') {   // GTAのスクリプトが「プレイヤーが死んだ」と知らせてくる(自分のPCからだけ)。つながっているページへ中継する
      const ra = String(req.socket.remoteAddress || '');
      const okLocal = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
      const now = Date.now();
      if (okLocal && req.method === 'GET' && now - (httpHandler.dt || 0) > 3000) {
        httpHandler.dt = now; log('GTA ☠ プレイヤーが死亡しました(負けを1増やします)');
        for (const c of wss.clients) send(c, { type: 'gtaDeath' });
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('OK'); return;
    }
    const mt = /^\/o\/([A-Za-z0-9]{6,16})(?:\/([A-Za-z0-9-]{0,16}))?\/?$/.exec(u.pathname);
    if (req.method !== 'GET' || !mt) { res.writeHead(mt ? 405 : 404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(mt ? 'GETのみです' : '中継プログラムは動いています。オーバーレイは /o/<キー> で開きます'); return; }
    if (!existsSync(OVPAGE)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('gift-live.html が見つかりません'); return; }
    const bg = /^[a-z]{1,8}$/.test(u.searchParams.get('bg') || '') ? u.searchParams.get('bg') : 't';
    const host = /^[A-Za-z0-9.\-]{1,80}(:\d{1,5})?$/.test(req.headers.host || '') ? req.headers.host : `localhost:${PORT}`;
    const p = new URLSearchParams({ ov: '1', bg, k: mt[1] });
    if (mt[2]) p.set('only', mt[2]);
    if (host !== 'localhost:8765') p.set('u', `ws://${host}`);   // 中継の場所が、いつもと違うときだけ
    const html = readFileSync(OVPAGE, 'utf8').replace(/<head[^>]*>/i, (m) => `${m}<script>location.hash=${JSON.stringify('#' + p.toString())}<\/script>`);
    res.writeHead(200, head); res.end(html);
  } catch { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('エラー'); }
}
const httpServer = createServer(httpHandler);
const wss = new WebSocketServer({ server: httpServer });
httpServer.on('listening', () => wss.emit('listening'));
httpServer.on('error', (e) => wss.emit('error', e));
httpServer.listen(PORT, HOST);
const toAll = (obj) => { for (const c of wss.clients) send(c, obj); };
// 長く何も送られない間に、ブラウザやネットワークが接続を切ってしまわないよう、20秒ごとに通信を送る(切らずに保つだけ)
setInterval(() => { for (const c of wss.clients) { try { if (c.readyState === 1) c.ping(); } catch {} } }, 20000).unref?.();
// オーバーレイが「つながっているつもりで、実は止まっている」状態に気づけるよう、10秒ごとに合図を送る
setInterval(() => { for (const c of wss.clients) { try { if (c.readyState === 1) c.send('{"type":"hb"}'); } catch {} } }, 10000).unref?.();
const pv = createPavlok({
  key: process.env.PAVLOK_API_KEY || '',
  url: process.env.PAVLOK_API_URL || undefined,
  max: numEnv('PAVLOK_MAX_VALUE', 100),
  cooldownMs: numEnv('PAVLOK_COOLDOWN_SEC', 0) * 1000,
  armMs: numEnv('PAVLOK_ARM_MINUTES', 0) * 60000,
  log: (m) => log(m),
  onChange: () => toAll(pv.state()),
  onResult: (r) => toAll({ type: 'pavlokResult', ...r }),
});

const steStore = createSteStore(path.join(path.dirname(fileURLToPath(import.meta.url)), 'ste-assets'));
const mc = createMc({
  armMs: numEnv('MC_ARM_MINUTES', 120) * 60000,
  log: (m) => log(m),
  onChange: () => toAll(mc.state()),
  onResult: () => {},   // 結果は、依頼したページにだけ返します
});

const CNTS = new Map();   // ギフトカウンターの最新の値(id → {n, goal})
const hk = createHotkey({ log: (m) => log(m) });
// ── Alt+; の見張り(Windows専用)。BEDROCKプラグインが、カウントダウンのWINのときに押す Alt+; を見て、Winを +1 するために使う ──
const KW_PS = `
$src=@"
using System; using System.Runtime.InteropServices; using System.Windows.Forms;
public class KW {
  delegate IntPtr LL(int n, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, LL cb, IntPtr h, uint t);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr k, int n, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
  static LL cb = Hook; static IntPtr hk;
  static IntPtr Hook(int n, IntPtr w, IntPtr l) {
    try {
      int m = w.ToInt32();
      if (n >= 0 && (m == 0x100 || m == 0x104)) {
        int vk = Marshal.ReadInt32(l, 0), sc = Marshal.ReadInt32(l, 4), fl = Marshal.ReadInt32(l, 8);
        if ((fl & 0x20) != 0) {
          if (vk == 0xBA || vk == 0xBB || vk == 0x6B || sc == 0x27) { Console.WriteLine("HIT " + vk + " " + sc); Console.Out.Flush(); }
          else if (vk == 0xBD || vk == 0x6D || sc == 0x0C) { Console.WriteLine("MINUS " + vk + " " + sc); Console.Out.Flush(); }
          else if (vk != 0x10 && vk != 0x11 && vk != 0x12 && vk != 0xA0 && vk != 0xA1 && vk != 0xA2 && vk != 0xA3 && vk != 0xA4 && vk != 0xA5) { Console.WriteLine("OTHER " + vk + " " + sc); Console.Out.Flush(); }
        }
      }
    } catch (Exception) { }
    return CallNextHookEx(hk, n, w, l);
  }
  public static void Run() { hk = SetWindowsHookEx(13, cb, GetModuleHandle(null), 0); Application.Run(); }
}
"@
Add-Type -TypeDefinition $src -ReferencedAssemblies System.Windows.Forms
[KW]::Run()`;

function createKeyWatch({ log = () => {}, onHit = () => {} } = {}) {   // onHit('alt+;') / onHit('alt+-')
  let ps = null, last = 0;
  function start() {
    if (ps) return true;
    if (process.platform !== 'win32') { log('キーの見張りは、Windowsの中継プログラムだけで使えます'); return false; }
    try {
      const enc = Buffer.from(KW_PS, 'utf16le').toString('base64');
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      ps = p; let buf = '';
      p.stdout.on('data', (d) => {
        buf += d.toString(); let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          const [kind, vk, sc] = line.split(' ');
          if (kind === 'OTHER') { log(`キーの見張り: Alt+キー(使わないキー) vk=${vk} sc=${sc}`); continue; }
          if (kind === 'HIT' || kind === 'MINUS') { log(`キーの見張り: Alt+${kind === 'MINUS' ? '-' : ';'} を検出 (vk=${vk} sc=${sc})`); const now = Date.now(); if (now - last > 400) { last = now; try { onHit(kind === 'MINUS' ? 'alt+-' : 'alt+;'); } catch (e) { /* なし */ } } }   // 押しっぱなしの連続は1回にまとめる
        }
      });
      p.stderr.on('data', (d) => { const t = d.toString().trim(); if (t) log(`キーの見張り: ${t.slice(0, 160)}`); });
      p.on('error', (e) => { log(`キーの見張り: PowerShellを起動できません(${e.message})`); if (ps === p) ps = null; });
      p.on('exit', () => { if (ps === p) ps = null; });
      log('キーの見張りを始めました(Alt+; で Win +1 / Alt+- で Win -1)');
      return true;
    } catch (e) { log(`キーの見張り: 起動できません(${e.message})`); ps = null; return false; }
  }
  function stop() { try { if (ps) ps.kill(); } catch (e) { /* なし */ } if (ps) log('キーの見張りを止めました'); ps = null; }
  return { start, stop, on: () => !!ps };
}

// Alt+; の見張り(ページで「Alt+; で Win +1」をオンにした画面にだけ知らせる)
const kwSync = () => { const any = [...wss.clients].some((c) => c._kw); if (any) kw.start(); else kw.stop(); };
const kw = createKeyWatch({ log: (m) => log(m), onHit: (key) => { for (const c of wss.clients) if (c._kw) send(c, { type: 'keyHit', key }); } });
const steMob = createSteMobile({ log: (m) => log(m), onState: (st) => { for (const c of wss.clients) send(c, st); } });
let steWin = 0, steCount = 0;
const mon = createMonitor({ log: (m) => log(m) });
const mcsrv = createMcServer({
  java: process.env.MC_JAVA || 'java',
  log: (m) => log(m),
  onChange: () => { toAll(mcsrv.state()); if (!mcsrv.running() && pageCount() === 0) armAutoQuit(AUTO_QUIT_SEC, 'サーバーが止まり、ページも閉じられた'); },
  onLine: (line) => toAll({ type: 'mcSrvLog', line }),
});

let startedLogged = false;
wss.on('listening', () => {
  if (startedLogged) return; startedLogged = true;   // 2回通知されても、起動の表示は1回だけ
  log(`中継プログラムを起動しました: ws://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  const st = pv.state();
  log(`Pavlok 接続コード【${PV_CODE}】(同じフォルダのページを開くと自動で入力されます)`);
  try { writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'relay-config.js'), `window.RELAY_CODE=${JSON.stringify(PV_CODE)};\n`); } catch { /* 書けなくても動きます */ }
  log(st.available ? 'Pavlok: APIキーは環境変数から読み込みました' : 'Pavlok: APIキーは未設定です(ページの「APIキー」から渡せます)');
  log(`Pavlok: zapの強さ上限 ${st.max} / 間隔 ${st.cooldown}秒 / ${st.armMinutes ? `有効にして ${st.armMinutes}分で自動解除` : '自動解除なし'}`);
  log(CLI_ID ? `TikTok @${CLI_ID} に接続します` : 'ページの「接続」ボタンから、TikTokのユーザーIDが送られてくるのを待っています');
});
// 同じフォルダの gift-live.html を、普段使っているブラウザで開く(--open をつけたとき)
let pageOpened = false;
function openPage() {
  if (pageOpened) return; pageOpened = true;   // 'listening' が2回通知されても、ページは1回だけ開く
  // すでにページ(窓)が開いているなら、もう1つは開かない(開きっぱなしの窓は、中継を起動し直すと、数秒で自動でつながり直す)
  setTimeout(() => {
    if (pageCount() > 0) { log('すでにページが開いているため、もう1つは開きません'); return; }
    openPageNow();
  }, 3500);
}
function openPageNow() {
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gift-live.html');
  if (!existsSync(f)) { log('gift-live.html が同じフォルダにないため、ページは開きません'); return; }
  try {
    const how = openGiftPage(f, () => log(`ページを自動で開けませんでした。手動で開いてください: ${f}`));
    log(how === 'app' ? 'ページを、専用ウィンドウ(タブなし)で開きました' : 'ページをブラウザで開きました');
  } catch { log(`ページを自動で開けませんでした。手動で開いてください: ${f}`); }
}
// ページ(ブラウザのウィンドウ)をすべて閉じたら、少し待って、中継プログラムも自動で終了します(stop-windows.bat と同じ結果)
// 「--open」で起動したときは有効(既定: 閉じて5秒後 / 最初にページが開くまでは3分待つ)。AUTO_QUIT_SEC=0 で無効、数字で秒数を変えられます
const AUTO_QUIT_SEC = process.env.AUTO_QUIT_SEC !== undefined && process.env.AUTO_QUIT_SEC !== '' ? Number(process.env.AUTO_QUIT_SEC) : (OPEN_PAGE ? 5 : 0);
let quitTimer = null, quitAt = 0;
const pageCount = () => { let n = 0; for (const c of wss.clients) if (!c._ov && !c._ext) n++; return n; };   // 配信用オーバーレイ(OBS)と、ほかのサイト(claude.ai のプレビューなど)から来た接続は数えない: この中継から開いた操作ページだけが対象
function armAutoQuit(sec, why) {
  if (!(AUTO_QUIT_SEC > 0)) return;
  const at = Date.now() + sec * 1000;
  if (quitTimer && quitAt <= at) return;   // すでに、同じかもっと早い終了が予約されていれば、そのまま(OBSのオーバーレイが何度つないでも、カウントをやり直さない)
  clearTimeout(quitTimer); quitAt = at;
  quitTimer = setTimeout(() => {
    quitTimer = null;
    if (pageCount() > 0) { try { log(`自動終了を見送り: 操作ページが ${pageCount()} 件つながっています(${[...wss.clients].filter((c) => !c._ov && !c._ext).map((c) => c._origin || '(なし)').join(', ')})`); } catch {} return; }
    if (mcsrv.running()) return;   // Minecraftサーバーが動いている間は、終了しない
    log(`${why}ため、中継プログラムを終了します`);
    process.emit('SIGINT');
  }, sec * 1000);
}
wss.on('listening', () => { if (OPEN_PAGE) Promise.race([pagePulled, new Promise((r) => setTimeout(r, 6000))]).then(() => setTimeout(openPage, 300)); armAutoQuit(180, 'ページが開かれなかった'); });
wss.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && OPEN_PAGE) {   // 中継がすでに動いているときは、もう1つは起動せず、ページだけを開く
    console.log('中継プログラムはすでに動いています。ページだけを開きます');
    pageOpened = false; openPage();
    setTimeout(() => process.exit(0), 800);
    return;
  }
  console.error('起動できませんでした:', e.message);
  process.exit(1);
});

let MULST = null;   // いまの倍率タイマー
let TMST = null;   // いまのタイマー(ページから送られてきた状態)
// ---------- 保存先(PCのフォルダ): ページの設定・画像を、store フォルダに書いておく ----------
// ブラウザの保存容量(約5MB)を使い切らないよう、ページの保存データ(プリセット・画像など)を、このフォルダにも置く。
// ページを開くたびに relay-store.js から読み込む。毎日1回、store-backup フォルダに控え(7日分)を作る
const HERE = path.dirname(fileURLToPath(import.meta.url));
const STORE_DIR = path.join(HERE, 'store');
const STORE_JS = path.join(HERE, 'relay-store.js');
// この store の目印(store を作り直したり、別のPCへ移したりしない限り、ずっと同じ)。ページは、この目印が前と同じブラウザのときだけ、ブラウザに残っている古い設定を使う(古い設定が store を上書きしないように)
const STORE_SID = (() => {
  const f = path.join(STORE_DIR, '.sid');
  try { const v = readFileSync(f, 'utf8').trim(); if (/^[A-Za-z0-9]{8,64}$/.test(v)) return v; } catch { /* なし */ }
  const v = randomBytes(12).toString('hex');
  try { mkdirSync(STORE_DIR, { recursive: true }); writeFileSync(f, v, 'utf8'); } catch { /* なし */ }
  return v;
})();
const STORE_SKIP = new Set(['relayCode', 'ovKey', 'mcPw']);   // 秘密のものは、書かない
const STORE = new Map();
const STORE_GROUPS = ['presets', 'images_index', 'settings'];
const IMG_DIR = path.join(STORE_DIR, 'images');   // 画像は、1枚ずつ普通の画像ファイルとして、ここに入れる
const IMG_RE = /data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+\/=]{200,}/g;
const IMG_EXT = { png: 'png', jpeg: 'jpg', webp: 'webp', gif: 'gif' }, EXT_MIME = { png: 'png', jpg: 'jpeg', webp: 'webp', gif: 'gif' };
function imgPack(v) {   // 文字になっている画像を、画像ファイルに書き出して、目印に置き換える(同じ画像は1枚だけ)
  if (!v.includes('data:image/')) return v;
  return v.replace(IMG_RE, (m, t) => {
    try {
      const buf = Buffer.from(m.slice(m.indexOf(',') + 1), 'base64'), name = createHash('sha1').update(buf).digest('hex').slice(0, 24) + '.' + IMG_EXT[t];
      const f = path.join(IMG_DIR, name);
      if (!existsSync(f)) { mkdirSync(IMG_DIR, { recursive: true }); const tmp = f + '.tmp'; writeFileSync(tmp, buf); renameSync(tmp, f); }
      return `@@IMG:${name}@@`;
    } catch { return m; }
  });
}
function imgUnpack(t) {
  if (!t.includes('@@IMG:')) return t;
  return t.replace(/@@IMG:([0-9a-f]{24}\.(?:png|jpg|webp|gif))@@/g, (m, name) => {
    try { return `data:image/${EXT_MIME[name.split('.')[1]]};base64,${readFileSync(path.join(IMG_DIR, name)).toString('base64')}`; } catch { log(`画像ファイルが見つかりません: ${name}`); return m; }
  });
}
const storeGroup = (k) => /^(imgGal|rarItemImg)$|img|image/i.test(k) ? 'images_index' : /preset/i.test(k) ? 'presets' : 'settings';
const keyFile = (k) => path.join(STORE_DIR, storeGroup(k), encodeURIComponent(k).replace(/\./g, '%2E') + '.txt');
function storeLoad() {
  try { mkdirSync(STORE_DIR, { recursive: true }); } catch { return; }
  const scan = (dir) => {
    let fs = []; try { fs = readdirSync(dir); } catch { return; }
    for (const f of fs) {
      if (!f.endsWith('.txt')) continue;
      let k; try { k = decodeURIComponent(f.slice(0, -4)); } catch { continue; }
      if (STORE_SKIP.has(k) || k.length > 150) continue;
      try {
        const raw = readFileSync(path.join(dir, f), 'utf8'), packed = imgPack(raw), want = keyFile(k);
        STORE.set(k, imgUnpack(packed));
        if (path.join(dir, f) !== want || packed !== raw) {   // 前の置き場所・画像が文字のままのものは、いま作り直す   // 前の置き場所(store 直下)にあるものは、分類フォルダへ移す
          mkdirSync(path.dirname(want), { recursive: true }); const tmp = want + '.tmp'; writeFileSync(tmp, packed, 'utf8'); renameSync(tmp, want);
          if (path.join(dir, f) !== want) { try { unlinkSync(path.join(dir, f)); } catch { /* なし */ } }
        }
      } catch { /* 読めないものは飛ばす */ }
    }
  };
  scan(STORE_DIR);
  for (const g of ['images', ...STORE_GROUPS]) scan(path.join(STORE_DIR, g));
}
function storeWriteJs() {
  try {
    const o = {}; for (const [k, v] of STORE) o[k] = v;
    const tmp = STORE_JS + '.tmp';
    writeFileSync(tmp, `window.RELAY_STORE_ID=${JSON.stringify(STORE_SID)};window.RELAY_STORE=${JSON.stringify(o)};\n`, 'utf8'); renameSync(tmp, STORE_JS);
  } catch (e) { log(`保存データの書き出しに失敗しました: ${e?.message || e}`); }
}
let storeJsT = null;
const storeJsLater = () => { clearTimeout(storeJsT); storeJsT = setTimeout(storeWriteJs, 300); };
function storeSnapshot() {   // 1日1回、store フォルダの控えを作る(7日分だけ残す)
  try {
    if (!STORE.size) return;
    const d = new Date(), day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const root = path.join(HERE, 'store-backup'), dir = path.join(root, day);
    if (existsSync(dir)) return;
    mkdirSync(dir, { recursive: true });
    for (const g of STORE_GROUPS) { let fs = []; try { fs = readdirSync(path.join(STORE_DIR, g)); } catch { continue; } mkdirSync(path.join(dir, g), { recursive: true }); for (const f of fs) if (f.endsWith('.txt')) writeFileSync(path.join(dir, g, f), readFileSync(path.join(STORE_DIR, g, f))); }
    try { const pd = path.join(STORE_DIR, 'preset-files'); const fs = readdirSync(pd); mkdirSync(path.join(dir, 'preset-files'), { recursive: true }); for (const f of fs) writeFileSync(path.join(dir, 'preset-files', f), readFileSync(path.join(pd, f))); } catch { /* まだ無い */ }
    const olds = readdirSync(root).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort().slice(0, -7);
    for (const o of olds) { try { rmSync(path.join(root, o), { recursive: true, force: true }); } catch { /* なし */ } }
    log(`保存データの控えを作りました(store-backup/${day})`);
  } catch (e) { log(`保存データの控えを作れませんでした: ${e?.message || e}`); }
}
const TRASH_DIR = path.join(HERE, 'store-trash'), TRASH_DAYS = 7;
const dayStr = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function toTrash(file, sub) {   // 消さずに、ごみ箱フォルダ(store-trash/日付/)へ移す
  try {
    const dir = path.join(TRASH_DIR, dayStr(), sub); mkdirSync(dir, { recursive: true });
    let dst = path.join(dir, path.basename(file)); if (existsSync(dst)) dst += '.' + Date.now();
    renameSync(file, dst); return true;
  } catch { return false; }
}
function trashPurge() {   // 7日たったものを、完全に消す
  try {
    const limit = dayStr(new Date(Date.now() - TRASH_DAYS * 86400000));
    for (const d of readdirSync(TRASH_DIR)) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < limit) { rmSync(path.join(TRASH_DIR, d), { recursive: true, force: true }); log(`ごみ箱の ${d} 分を完全に消しました`); }
  } catch { /* なし */ }
}
function imgSweep() {   // どこからも使われなくなった画像を、ごみ箱へ。ごみ箱の中のものが、また使われていたら戻す
  try {
    if (!STORE.size) return;
    const refs = new Set();
    for (const g of STORE_GROUPS) { let fs = []; try { fs = readdirSync(path.join(STORE_DIR, g)); } catch { continue; } for (const f of fs) { if (!f.endsWith('.txt')) continue; try { for (const m of readFileSync(path.join(STORE_DIR, g, f), 'utf8').matchAll(/@@IMG:([0-9a-f]{24}\.\w+)@@/g)) refs.add(m[1]); } catch { /* 読めない */ } } }
    try { for (const f of readdirSync(PRESET_DIR)) { if (!f.endsWith('.json')) continue; try { for (const m of readFileSync(path.join(PRESET_DIR, f), 'utf8').matchAll(/@@IMG:([0-9a-f]{24}\.\w+)@@/g)) refs.add(m[1]); } catch { /* 読めない */ } } } catch { /* なし */ }   // プリセットのファイルが使っている画像も、残す
    let have = new Set(); try { have = new Set(readdirSync(IMG_DIR)); } catch { /* なし */ }
    let moved = 0, back = 0;
    for (const name of have) { if (name.endsWith('.tmp') || refs.has(name)) continue; try { if (Date.now() - statSync(path.join(IMG_DIR, name)).mtimeMs < 600000) continue; } catch { continue; } if (toTrash(path.join(IMG_DIR, name), 'images')) moved++; }
    const missing = [...refs].filter((n) => !have.has(n));
    if (missing.length) {
      try { for (const d of readdirSync(TRASH_DIR)) for (const n of missing) { const f = path.join(TRASH_DIR, d, 'images', n); if (existsSync(f) && !existsSync(path.join(IMG_DIR, n))) { mkdirSync(IMG_DIR, { recursive: true }); renameSync(f, path.join(IMG_DIR, n)); back++; } } } catch { /* なし */ }
    }
    if (moved || back) log(`画像の整理: 使われていない ${moved} 枚をごみ箱へ(store-trash)、${back} 枚を戻しました`);
  } catch (e) { log(`画像の整理に失敗しました: ${e?.message || e}`); }
}
// ── プリセットは、1つずつ store/preset-files/ にもファイルで残す。プリセットを消したときだけ、ごみ箱へ移る ──
const PRESET_DIR = path.join(STORE_DIR, 'preset-files'), PRESET_CACHE = new Map();
const presetFile = (id) => path.join(PRESET_DIR, String(id).replace(/[^\w.\-]/g, '_').slice(0, 80) + '.json');
function presetFilesSync(listObj) {   // trgPresets の内容を、ファイルに合わせる(増えた・変わったものを書き、消えたものはごみ箱へ)
  try {
    const list = Array.isArray(listObj?.list) ? listObj.list.filter((x) => x && x.id != null) : null; if (!list) return;
    mkdirSync(PRESET_DIR, { recursive: true });
    const ids = new Set();
    for (const x of list) {
      const f = presetFile(x.id); ids.add(path.basename(f));
      const txt = JSON.stringify(x); if (PRESET_CACHE.get(f) === txt) continue;
      const tmp = f + '.tmp'; writeFileSync(tmp, imgPack(txt), 'utf8'); renameSync(tmp, f); PRESET_CACHE.set(f, txt);
    }
    for (const n of readdirSync(PRESET_DIR)) if (n.endsWith('.json') && !ids.has(n)) { toTrash(path.join(PRESET_DIR, n), 'presets'); PRESET_CACHE.delete(path.join(PRESET_DIR, n)); }
  } catch (e) { log(`プリセットのファイルを書けませんでした: ${e?.message || e}`); }
}
function presetFilesRecover() {   // 起動時: ファイルにあるのに一覧から消えているプリセットを、一覧へ戻す
  try {
    if (!existsSync(PRESET_DIR)) return;
    const fs = readdirSync(PRESET_DIR).filter((n) => n.endsWith('.json')); if (!fs.length) return;
    let o = null; try { o = JSON.parse(STORE.get('trgPresets') || 'null'); } catch { /* なし */ }
    if (!o || !Array.isArray(o.list)) o = { cur: null, list: [], rev: 0 };
    const have = new Set(o.list.map((x) => String(x?.id))); let n = 0;
    for (const f of fs) {
      let x; try { x = JSON.parse(imgUnpack(readFileSync(path.join(PRESET_DIR, f), 'utf8'))); } catch { continue; }
      if (x && x.id != null && !have.has(String(x.id))) { o.list.push(x); have.add(String(x.id)); n++; }
    }
    if (!n) return;
    if (!o.cur || !o.list.some((x) => x.id === o.cur)) o.cur = o.list[0].id;
    o.rev = (o.rev || 0) + 1;
    const v = JSON.stringify(o), kf = keyFile('trgPresets'); mkdirSync(path.dirname(kf), { recursive: true }); writeFileSync(kf, imgPack(v), 'utf8'); STORE.set('trgPresets', v);
    log(`プリセットを ${n} 件、ファイルから一覧へ戻しました`);
  } catch (e) { log(`プリセットを戻せませんでした: ${e?.message || e}`); }
}
storeLoad(); presetFilesRecover(); { try { presetFilesSync(JSON.parse(STORE.get('trgPresets') || 'null')); } catch { /* なし */ } } storeSnapshot(); storeWriteJs(); imgSweep(); trashPurge();
setInterval(() => { imgSweep(); trashPurge(); }, 6 * 3600 * 1000).unref?.();   // 空でも書く(ページが「保存先あり」と分かるように)
log(`保存先(PCのフォルダ): store に ${STORE.size} 件`);
const storeOk = (k) => typeof k === 'string' && k.length >= 1 && k.length <= 150 && !/[\u0000-\u001f]/.test(k) && !STORE_SKIP.has(k);

// 開発用(Dev)のフォルダだけ: dev.txt があると、「ライブと同じ流れで送る」ボタンが使える(配布版には dev.txt を入れません)
const IS_DEV = existsSync(new URL('./dev.txt', import.meta.url));
let DASH = null;   // ダッシュボードのページがつないでいる経路(id・TikFinity経由か・URL)
let WINST = null;   // いまのWin数(ページから送られてきた値)。あとからつながった配信用オーバーレイにも渡します
wss.on('connection', (ws, req) => {
  { const o = String(req?.headers?.origin || ''); ws._origin = o; ws._ext = /^https?:\/\//i.test(o) && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(o); }   // file:// や null のページは、ページ自身が知らせる(pageInfo)   // 別のサイトのページからの接続(開いたままでも、終了を止めない)
  if (!ws._ext) clearTimeout(quitTimer);   // ページが開いている間は終了しない
  ws._room = null;
  if (PAGE_NEW) send(ws, { type: 'pageNew', hash: PAGE_NEW });
  if (CODE_PENDING.length) send(ws, { type: 'codeUpdate', files: CODE_PENDING });
  send(ws, pv.state());
  send(ws, { type: 'dev', on: IS_DEV });
  send(ws, mc.state());
  if (WINST) send(ws, { type: 'win', ...WINST });
  if (TMST) send(ws, { type: 'timer', ...TMST });
  if (MULST) send(ws, { type: 'mul', ...MULST });
  const join = (rawId, manual = false, src = '', tfUrl = '') => {
    let id = String(rawId || CLI_ID || '').replace(/^@/, '');
    if (src === 'tikfinity' && !ID_RE.test(id)) id = 'tikfinity';   // TikFinity経由のときは、ユーザーIDは要らない
    if (!ID_RE.test(id)) {
      send(ws, { type: 'status', state: 'error', message: 'TikTokのユーザーIDが正しくありません' });
      return;
    }
    leave(ws);
    const room = getRoom(id, manual, src, tfUrl);
    room.clients.add(ws);
    ws._room = room;
    log(`  ページがつながりました(${room.src === 'tikfinity' ? 'TikFinity経由' : '直接'} / このルームのページ: ${room.clients.size}台)`);
    if (room.src === 'tikfinity' && (typeof room.tfLive === 'boolean' || room.tfLive === null)) send(ws, { type: 'tfLive', isLive: room.tfLive });   // 先に配信の状態を知らせる(状態の知らせで、数え始めてしまわないように)
    if (room.status) send(ws, room.status);
    if (room.gifts.length) send(ws, { type: 'giftList', gifts: room.gifts });
    if (room.likeTotal) send(ws, likeState(room));
  };
  ws._rejoin = (id, src, tf) => join(id, false, src, tf);
  if (CLI_ID) join(CLI_ID);
  send(ws, mcsrv.state()); mcsrv.lines().forEach((line) => send(ws, { type: 'mcSrvLog', line }));
  ws.on('message', (buf) => {
    let m;
    try { m = JSON.parse(String(buf)); } catch { return; }
    if (m.type === 'hello') {
      // 配信用オーバーレイ(OBS・プレビュー)は、ダッシュボードと同じルームにつなぐ(別の経路につながって、ギフトが届かなくなるのを防ぐ)
      ws._ov = m.ov === true;
      let id = CLI_ID || m.uniqueId, src = m.src === 'tikfinity' ? 'tikfinity' : '', tf = String(m.tfUrl || ''), manual = m.manual === true;
      if (!ws._ov) {
        DASH = { id, src, tf };
        for (const c of wss.clients) if (c !== ws && c._ov && c._rejoin) c._rejoin(id, src, tf);
      } else if (DASH) { id = DASH.id; src = DASH.src; tf = DASH.tf; manual = false; }
      join(id, manual, src, tf);
    }
    else if (m.type === 'autoConn') { AUTO = m.on !== false; log(`自動接続: ${AUTO ? 'オン' : 'オフ'}`); if (AUTO) for (const rm of rooms.values()) if (!rm.starting && rm.status?.state !== 'connected' && rm.clients.size) scheduleRetry(rm); }
    else if (m.type === 'storeSet' || m.type === 'storeDel') {   // ページの保存データ(1件)を、store フォルダに書く/消す
      if (!codeOk(String(m.code || ''))) return;
      if (m.sid !== STORE_SID) { if (!storeOk.warned) { storeOk.warned = true; log('古い画面(または別のブラウザ)から保存データが送られてきたため、受け付けませんでした。ページを開き直してください'); } return; }   // 前の版のページや、別の store を使っていたブラウザからは、保存データを受け付けない(古い内容で上書きされるのを防ぐ)
      const k = m.key;
      if (!storeOk(k)) return;
      try {
        if (m.type === 'storeSet') {
          const v = String(m.value ?? '');
          if (v.length > 30_000_000 || (!STORE.has(k) && STORE.size >= 2000)) return;
          if (k === 'trgPresets' && STORE.has(k)) {   // 古い画面(開きっぱなしのタブなど)が、新しいプリセットを古い内容で上書きしないようにする
            try { const o1 = JSON.parse(STORE.get(k)), n1 = JSON.parse(v); if (Number.isFinite(o1?.rev) && Number.isFinite(n1?.rev) && n1.rev < o1.rev) { log(`古い画面からのプリセット保存を断りました(版 ${n1.rev} < ${o1.rev})。ページを開き直してください`); send(ws, { type: 'storeAck', key: k, len: STORE.get(k).length }); return; } } catch { /* 読めなければ、そのまま保存 */ }
          }
          const f = keyFile(k); mkdirSync(path.dirname(f), { recursive: true }); const old0 = STORE.get(k); if (old0 && old0.length > 50000 && v.length < old0.length * 0.3) toTrash(f, 'keys');   // 急に小さくなるときは、前のものをごみ箱に残す
          const tmp = f + '.tmp'; writeFileSync(tmp, imgPack(v), 'utf8'); renameSync(tmp, f);
          STORE.set(k, v); send(ws, { type: 'storeAck', key: k, len: v.length });
          if (k === 'trgPresets') { try { presetFilesSync(JSON.parse(v)); } catch { /* なし */ } }
        } else {
          toTrash(keyFile(k), 'keys');
          STORE.delete(k); send(ws, { type: 'storeAck', key: k, len: -1 });
        }
        storeJsLater();
      } catch (e) { log(`保存データを書けませんでした(${String(k).slice(0, 30)}): ${e?.message || e}`); }
    }
    else if (m.type === 'codeCheck') { if (codeOk(String(m.code || ''))) checkCode(); }
    else if (m.type === 'codeApply') {   // ページの「更新」ボタン: 新しい版に入れ替える(そのあと、ページが再起動を頼む)
      if (!codeOk(String(m.code || ''))) { send(ws, { type: 'codeApplied', ok: false, message: '接続コードが違います' }); return; }
      applyCode().then((files) => send(ws, { type: 'codeApplied', ok: true, files }), (e) => { log(`中継プログラムの更新に失敗: ${e?.message || e}`); send(ws, { type: 'codeApplied', ok: false, message: String(e?.message || e) }); });
    }
    else if (m.type === 'giftLog') {   // ページから: 届いたギフトを、gift-log/日付.txt に1行記録する(メモ帳で開ける)
      if (!codeOk(String(m.code || ''))) return;
      try {
        const cl = (v, n) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').slice(0, n);
        const d = new Date(), p2 = (x) => String(x).padStart(2, '0');
        const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
        const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gift-log');
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${day}.txt`);
        const sub = Math.max(0, Math.round(+m.coins || 0)) * Math.max(1, Math.round(+m.count || 1));
        const isPrize = String(m.trigger || '').startsWith('景品:');   // 景品の行は、同じギフトの続きなので、合計には足さない
        let total = 0;
        try { const mm = [...readFileSync(file, 'utf8').matchAll(/本日の合計コイン数: (\d+)/g)]; if (mm.length) total = Number(mm[mm.length - 1][1]) || 0; } catch { /* まだファイルがない */ }
        if (!isPrize) total += sub;
        const line = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}  ギフト名: ${cl(m.name, 60)}  ID: ${cl(m.id, 30)}  コイン数: ${Math.max(0, Math.round(+m.coins || 0))} ×${Math.max(1, Math.round(+m.count || 1))}  トリガー名: ${cl(m.trigger, 300)}  本日の合計コイン数: ${total}\r\n`;
        writeFileSync(file, (existsSync(file) ? '' : '\ufeff') + line, { encoding: 'utf8', flag: 'a' });
      } catch (e) { log(`ギフトの記録に失敗しました: ${e?.message || e}`); }
    }
    else if (m.type === 'pageHash') {   // ページが、自分の中身の指紋(SHA-256)を知らせる。中継のオーバーレイ用ページ(gift-live.html)と違えば、送り直してもらう(ダウンロードし直さなくて済む)
      if (!codeOk(String(m.code || ''))) return;
      const h = /^[0-9a-f]{64}$/.test(String(m.hash || '')) ? String(m.hash) : '';
      let mine = ''; try { mine = createHash('sha256').update(readFileSync(OVPAGE)).digest('hex'); } catch {}
      send(ws, { type: 'pageSync', need: !!h && h !== mine });
    }
    else if (m.type === 'pageSend') {   // 最新のページの中身を受け取って、gift-live.html を入れ替える(接続コードが合っているときだけ。前のものは gift-live.prev.html に残す)
      const html = typeof m.html === 'string' ? m.html : '';
      let ok = false, why = '';
      if (!codeOk(String(m.code || ''))) why = '接続コードが違います';
      else if (html.length < 100000 || html.length > 8_000_000 || !/^\s*<!doctype html/i.test(html) || !html.includes('ZINOVA')) why = 'ページの内容が正しくありません';
      else if (createHash('sha256').update(html, 'utf8').digest('hex') !== String(m.hash || '')) why = '内容が途中で変わりました';
      else {
        try {
          if (existsSync(OVPAGE)) writeFileSync(OVPAGE.replace(/\.html$/, '.prev.html'), readFileSync(OVPAGE));
          const tmp = OVPAGE + '.tmp'; writeFileSync(tmp, html, 'utf8'); renameSync(tmp, OVPAGE);
          ok = true; log('オーバーレイ用のページ(gift-live.html)を、最新に更新しました');
        } catch (e) { why = '書き込めませんでした'; log(`ページの更新に失敗: ${e.message}`); }
      }
      send(ws, { type: 'pageSynced', ok, message: why });
    }
    else if (m.type === 'ovSave') {   // ページから設定を預かる(接続コードが合っているときだけ)
      const k = String(m.k || ''), only = String(m.only || ''), data = typeof m.data === 'string' ? m.data : '';
      if (!codeOk(String(m.code || ''))) send(ws, { type: 'ovSaved', ok: false, k, only, message: '接続コードが違います' });
      else if (!OV_K.test(k) || !OV_ONLY.test(only) || !data || data.length > OV_MAX) send(ws, { type: 'ovSaved', ok: false, k, only, message: '設定を預けられません' });
      else {
        OV.set(`${k}.${only || 'all'}`, { d: data, t: Date.now() });
        if (OV.size > OV_KEEP) for (const [kk] of [...OV.entries()].sort((a, b) => a[1].t - b[1].t).slice(0, OV.size - OV_KEEP)) OV.delete(kk);
        ovFlush();
        send(ws, { type: 'ovSaved', ok: true, k, only });
        for (const c of wss.clients) if (c !== ws && c._ov === `${k}.${only || 'all'}`) send(c, { type: 'ovUpdated', k, only });   // 開いているオーバーレイに、更新を知らせる
      }
    }
    else if (m.type === 'pageInfo') {   // ページが、自分がこの中継から開いたものか知らせる: ほかのサイト(claude.ai のプレビューなど)なら、自動終了の数に入れない
      ws._ext = m.local === false;
      if (!ws._ext) clearTimeout(quitTimer); else if (pageCount() === 0) armAutoQuit(AUTO_QUIT_SEC, 'ページが閉じられた(外部のページだけが残っている)');
    }
    else if (m.type === 'ovTest') {   // ページのテストボタンの発動を、配信用オーバーレイ(OBSなど)にも流す(接続コードが合っているときだけ)
      if (codeOk(String(m.code || ''))) {
        const ev = { type: 'gift', test: true, giftName: String(m.giftName || '').slice(0, 60), diamondCount: Math.max(0, Math.min(99999, Number(m.diamondCount) || 0)), repeatCount: Math.max(1, Math.min(999, Number(m.repeatCount) || 1)), nickname: String(m.nickname || 'テスト').slice(0, 30), seed: String(m.seed || Math.random().toString(36).slice(2, 12)).slice(0, 24) };
        if (ev.giftName) for (const c of wss.clients) if (c !== ws) send(c, ev);
      }
    }
    else if (m.type === 'cntSet') {   // ギフトカウンターの値(ダッシュボード → OBSのオーバーレイ)。接続コードが合っているときだけ
      const id = String(m.id || '');
      if (codeOk(String(m.code || '')) && /^[A-Za-z0-9]{1,8}$/.test(id) && (CNTS.has(id) || CNTS.size < 50)) {
        const v = { n: Math.max(0, Math.min(1e12, Math.floor(+m.n) || 0)), goal: Math.max(1, Math.min(1e9, Math.floor(+m.goal) || 1)) };
        CNTS.set(id, v);
        for (const c of wss.clients) if (c !== ws) send(c, { type: 'cnt', id, ...v });
      }
    }
    else if (m.type === 'cntGet') { const id = String(m.id || ''); const v = CNTS.get(id); if (v) send(ws, { type: 'cnt', id, ...v }); }
    else if (m.type === 'ovVid') {   // ページから手動で発動した動画を、🎬 動画オーバーレイ(OBSなど)にも流す(接続コードが合っているときだけ)
      if (codeOk(String(m.code || '')) && m.vid && typeof m.vid === 'object') {
        const n = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
        const vid = { on: true, src: String(m.vid.src || '').trim().slice(0, 500), vol: n(m.vid.vol, 0, 100, 100), sz: n(m.vid.sz, 10, 100, 100), fit: m.vid.fit === 'cover' ? 'cover' : 'contain', dur: n(m.vid.dur, 0, 3600, 0) };
        if (vid.src) for (const c of wss.clients) if (c !== ws) send(c, { type: 'vid', vid });
      }
    }
    else if (m.type === 'ovGet') {   // 配信用オーバーレイが、設定を取りにくる
      const k = String(m.k || ''), only = String(m.only || '');
      if (OV_K.test(k) && OV_ONLY.test(only)) { ws._ov = `${k}.${only || 'all'}`; if (pageCount() === 0) armAutoQuit(AUTO_QUIT_SEC, 'ページが閉じられた(オーバーレイだけが残っている)'); const v = OV.get(ws._ov); send(ws, { type: 'ovCfg', k, only, data: v ? v.d : null }); }
    }
    else if (m.type === 'timerSet') {   // ページのタイマーの状態を、配信用オーバーレイ全員に知らせる
      if (codeOk(String(m.code || ''))) {
        const cl = (v, hi) => Math.max(0, Math.min(hi, Math.round(+v) || 0));
        TMST = { run: m.run === true, rem: cl(m.rem, 359999000), total: cl(m.total, 359999000) };
        for (const c of wss.clients) if (c !== ws) send(c, { type: 'timer', ...TMST });
      }
    }
    else if (m.type === 'mulSet') {   // 倍率タイマーの状態を、配信用オーバーレイ全員に知らせる
      if (codeOk(String(m.code || ''))) {
        const cl = (v, hi) => Math.max(0, Math.min(hi, Math.round(+v) || 0));
        MULST = { run: m.run === true, rem: cl(m.rem, 359999000), total: cl(m.total, 359999000) };
        for (const c of wss.clients) if (c !== ws) send(c, { type: 'mul', ...MULST });
      }
    }
    else if (m.type === 'keyWatch') {   // ページから: Alt+; の見張りを、オン・オフする(接続コードが合っているときだけ)
      if (codeOk(String(m.code || ''))) { ws._kw = m.on === true; kwSync(); }
    }
    else if (m.type === 'winSet') {   // ページで変えたWin数を、配信用オーバーレイ全員に知らせる
      if (codeOk(String(m.code || ''))) {
        const cl = (v, lo) => Math.max(lo, Math.min(999, Math.round(+v) || 0));
        WINST = { n: cl(m.n, -999), goal: cl(m.goal, 0) }; if (Number.isFinite(+m.w) && Number.isFinite(+m.l)) { WINST.w = cl(m.w, 0); WINST.l = cl(m.l, 0); }
        for (const c of wss.clients) if (c !== ws) send(c, { type: 'win', ...WINST });
      }
    }
    else if (m.type === 'steGet') {   // STE(Streamtoearn)のギフト表・画像・効果音を、このパソコンから取ってくる(ブラウザの制限を受けないため)
      (async () => {
        const id = String(m.id || '').slice(0, 40), fail = (message) => send(ws, { type: 'steData', id, ok: false, message });
        if (!codeOk(String(m.code || ''))) return fail('接続コードが違います');
        let u; try { u = new URL(String(m.url || '')); } catch { return fail('アドレスが正しくありません'); }
        const okHost = ['api.streamtoearn.io', 'app.streamtoearn.io', 'streamtoearnprod1.s3.eu-central-1.amazonaws.com'];
        if (u.protocol !== 'https:' || !okHost.includes(u.hostname)) return fail('STE以外のアドレスは取ってこられません');
        try {
          const isData = u.pathname.includes('/getpreset/');
          // 画像・効果音は、保存済みならSTEには接続しない。STEから取るときは、STEのページから開いたときと同じ「どこから来たか」の印を付ける
          const out = await steStore.get(u.href, async (url) => {
            const r = await fetch(url, { signal: AbortSignal.timeout(25000), headers: { Referer: 'https://app.streamtoearn.io/', Origin: 'https://app.streamtoearn.io', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', Accept: '*/*' } });
            if (!r.ok) throw new Error('取れませんでした(' + r.status + ')');
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length > 8e6) throw new Error('ファイルが大きすぎます');
            return { buf, ct: r.headers.get('content-type') || '' };
          }, isData);
          send(ws, { type: 'steData', id, ok: true, ct: out.ct, cached: !!out.cached, b64: out.buf.toString('base64') });
        } catch (e) { const t = String(e?.message || e); fail(/^(取れ|ファイル)/.test(t) ? t : '取れませんでした: ' + t); }
      })();
    }
    else if (m.type === 'getGifts' && ws._room) fetchGifts(ws._room);
    else if (m.type === 'manual') {   // ページの「すぐ発動」(手動ガチャ): 同じ部屋の全員(配信用オーバーレイも)に、発動を知らせる
      if (ws._room && codeOk(String(m.code || ''))) broadcast(ws._room, { type: 'manual', name: String(m.name || '').slice(0, 40), nickname: String(m.nickname || 'あなた').slice(0, 30) });
      else send(ws, { type: 'pavlokResult', ok: false, message: ws._room ? '接続コードが違います' : '先にTikTokに接続してください' });
    }
    else if (m.type === 'fakeGift') {
      if (!IS_DEV) return;   // ページの「ライブと同じ流れで送る」: 本物のギフトと同じ入り口で処理する
      if (!codeOk(String(m.code || ''))) send(ws, { type: 'ovSaved', ok: false, message: '接続コードが違います' });
      else if (ws._room && m.name) { log(`  └ ライブと同じ流れのテスト: このルームのページ ${ws._room.clients.size}台に配ります`); onGiftEv(ws._room, { giftName: String(m.name).slice(0, 60), giftId: m.id || null, diamondCount: Math.max(0, Math.round(+m.coins || 0)), repeatCount: Math.max(1, Math.min(99, Math.round(+m.count || 1))), nickname: String(m.nickname || 'テスト').slice(0, 30) }, { fake: true, counted: m.counted === true }); }
    }
    else if (m.type === 'ovRecv') { log(`  └ オーバーレイ(${String(m.only || '全部入り').slice(0, 20)})が受け取りました: ${String(m.name || '').slice(0, 40)}`); }   // 配信用オーバーレイに、ギフトが届いたか確かめる用
    else if (m.type === 'pavlokConfig') { pv.setRules(m.rules); if (m.wake != null) pv.setWake(m.wake); }
    else if (m.type === 'pavlokArm') send(ws, { type: 'pavlokResult', ...pv.arm(ws, String(m.code || ''), PV_CODE) });
    else if (m.type === 'pavlokKeys') send(ws, { type: 'pavlokResult', ...pv.setKeys(String(m.code || ''), PV_CODE, m.keys) });
    else if (m.type === 'pavlokLimits') send(ws, { type: 'pavlokResult', ...pv.setLimits(String(m.code || ''), PV_CODE, m) });
    else if (m.type === 'pavlokKeyClear') pv.clearKey();
    else if (m.type === 'pavlokStop') pv.disarm('ページから停止');
    else if (m.type === 'relayQuit') {
      const a = Buffer.from(String(m.code || '')), b = Buffer.from(PV_CODE);
      if (a.length === b.length && timingSafeEqual(a, b)) { send(ws, { type: 'pavlokResult', ok: true, message: '中継プログラムを終了します' }); setTimeout(() => process.emit('SIGINT'), 200); }
      else send(ws, { type: 'pavlokResult', ok: false, message: '接続コードが違います' });
    }
    else if (m.type === 'relayRestart') {   // ページの「再起動」ボタン: 同じ設定で、自分を起動し直す
      if (codeOk(String(m.code || ''))) { send(ws, { type: 'pavlokResult', ok: true, message: '中継プログラムを再起動します' }); RESTARTING = true; setTimeout(() => process.emit('SIGINT'), 200); }
      else send(ws, { type: 'pavlokResult', ok: false, message: '接続コードが違います' });
    }
    else if (m.type === 'mcConfig') send(ws, { type: 'pavlokResult', scope: 'mc', ...mc.setConfig(String(m.code || ''), PV_CODE, m) });
    else if (m.type === 'mcArm') send(ws, { type: 'pavlokResult', scope: 'mc', ...mc.arm(ws, String(m.code || ''), PV_CODE) });
    else if (m.type === 'mcStop') mc.disarm('ページから停止');
    else if (m.type === 'mcTest') mc.test(String(m.code || ''), PV_CODE).then((r) => send(ws, { type: 'pavlokResult', scope: 'mc', ...r }));
    else if (m.type === 'mcRun') mc.run(ws, m.cmds, m.vars, m.why);
    else if (m.type === 'gtaLog') {   // GTAのMODのログから、使われた命令の一覧を読む(接続コード必須)
      if (!codeOk(String(m.code || ''))) send(ws, { type: 'gtaLog', ok: false, message: '接続コードが違います' });
      else readGtaLog().then((x) => send(ws, { type: 'gtaLog', ...x })).catch((e) => send(ws, { type: 'gtaLog', ok: false, message: `読めませんでした(${e.message})` }));
    }
    else if (m.type === 'steLink') {   // STEモバイルコントローラーのリンクを受け取り、このパソコンからSTEにつなぐ(接続コード必須)
      if (!codeOk(String(m.code || ''))) send(ws, { type: 'pavlokResult', scope: 'mc', ok: false, message: 'STEモバイル: 接続コードが違います' });
      else { const r = steMob.setLink(String(m.url || '').slice(0, 600)); if (!r.ok) send(ws, { type: 'pavlokResult', scope: 'mc', ok: false, message: 'STEモバイル: ' + r.error }); else send(ws, steMob.state()); }
    }
    else if (m.type === 'steRun') {   // STEモバイルコントローラーのイベントを、番号か名前で発動する(接続コード必須)
      const reply = (ok, message) => send(ws, { type: 'pavlokResult', scope: 'mc', ok, message });
      if (!codeOk(String(m.code || ''))) reply(false, 'STEモバイル: 接続コードが違います');
      else {
        const now = Date.now(); if (now - steWin > 10000) { steWin = now; steCount = 0; }
        if (++steCount > 60) reply(false, 'STEモバイル: 送りすぎています。少し待ってください');
        else steMob.run(String(m.ref ?? '').slice(0, 60), m.mult).then((r) => { if (r.ok) log(`STEモバイル ▶ ${r.name}${m.mult > 1 ? ' ×' + m.mult : ''}${m.why ? '  (' + String(m.why).slice(0, 40) + ')' : ''}`); if (!r.ok || m.test) reply(r.ok, r.ok ? `STE: 「${r.name}」を発動しました` : 'STE: ' + r.error); });
      }
    }
    else if (m.type === 'gtaRun') {   // GTAのMOD(127.0.0.1:6720)へ「命令名:値」を送る(接続コード必須)
      const reply = (ok, message) => send(ws, { type: 'pavlokResult', scope: 'mc', ok, message });
      const cmd = String(m.cmd || '').trim();
      const mt = /^([A-Za-z0-9_-]{2,40})(?::([^\r\n\/?#\\]{0,60}))?$/.exec(cmd);
      if (!codeOk(String(m.code || ''))) reply(false, 'GTA: 接続コードが違います');
      else if (!mt) reply(false, 'GTA: 命令の形が正しくありません(例: spawn_vehicle:scorcher)');
      else {
        const now = Date.now(); if (now - gtaWin > 10000) { gtaWin = now; gtaCount = 0; }
        if (++gtaCount > 60) reply(false, 'GTA: 送りすぎています。少し待ってください');
        else {
          const pth = '/' + mt[1] + (mt[2] !== undefined ? ':' + encodeURIComponent(mt[2]) : '');
          const rq = httpRequest({ host: '127.0.0.1', port: GTA_PORT, path: pth, method: 'GET', timeout: 4000 }, (rs) => { rs.resume(); if (rs.statusCode >= 200 && rs.statusCode < 300) log(`GTA ▶ ${cmd}${m.why ? '  (' + String(m.why).slice(0, 40) + ')' : ''}`); else { log(`GTA ✕ ${cmd} → MODが断りました(HTTP ${rs.statusCode})`); reply(false, `GTA: MODが命令を受け付けませんでした(HTTP ${rs.statusCode})。STEのMOD(6720)は、ブラウザ以外の送り元を断ります`); } });
          rq.on('timeout', () => rq.destroy(new Error('timeout')));
          rq.on('error', () => reply(false, `GTAのMODにつながりません(ポート ${GTA_PORT})。ゲームを起動して、gta フォルダの ZinovaGta.cs が scripts に入っているか確認してください`));
          rq.end();
        }
      }
    }
    else if (m.type === 'monVid') {   // PCのメインモニターに、動画・画像を全画面で映す(接続コード必須。Windowsのみ。映せないときは、ページ側で代わりに流します)
      const v = m.vid && typeof m.vid === 'object' ? m.vid : {};
      const src = String(v.src || '').trim().slice(0, 500);
      let r = { ok: false };
      if (codeOk(String(m.code || '')) && src) {
        const isImg = /\.(png|jpe?g|gif|webp|avif|bmp)(\?|#|$)/i.test(src);
        if (/^https?:\/\//i.test(src)) r = mon.play({ url: src, isImg, dur: v.dur });
        else {
          const name = src.replace(/^.*[\\/]/, ''), file = path.join(VID_DIR, name);
          if (name && !name.startsWith('.') && VID_TYPES[path.extname(name).toLowerCase()] && path.dirname(file) === VID_DIR && existsSync(file)) r = mon.play({ file, isImg, dur: v.dur });
          else r = { ok: false, message: '動画・画像が videos フォルダにありません' };
        }
      }
      if (!r.ok) send(ws, { type: 'monVid', ok: false, vid: { on: true, src, vol: 0, sz: 100, fit: 'contain', dur: Math.round(+v.dur) || 0 } });
    }
    else if (m.type === 'hkRun') {   // ホットキーを押す(接続コード必須。Windowsのみ)
      if (!codeOk(String(m.code || ''))) send(ws, { type: 'pavlokResult', scope: 'mc', ok: false, message: 'ホットキー: 接続コードが違います' });
      else { const r = hk.run(m.steps, String(m.why || '').slice(0, 40)); if (!r.ok || m.test) send(ws, { type: 'pavlokResult', scope: 'mc', ok: r.ok, message: r.message }); }
    }
    else if (m.type === 'mcSrvScan' || m.type === 'mcSrvStart' || m.type === 'mcSrvStop') {
      const reply = (r) => send(ws, { type: 'pavlokResult', scope: 'mc', ...r });
      if (!codeOk(String(m.code || ''))) { reply({ ok: false, message: '接続コードが違います' }); }
      else if (m.type === 'mcSrvScan') { const r = mcsrv.scan(m.dir); send(ws, { type: 'mcSrvScan', ...r }); if (!r.ok) reply(r); }
      else if (m.type === 'mcSrvStart') { reply(mcsrv.start(m.dir, String(m.jar || ''), m.mem, m.rcon && m.rcon.write ? { write: true, port: m.rcon.port, password: m.rcon.password } : null)); }
      else mcsrv.stop().then(reply);
    }
    else if (m.type === 'pavlokTestRule') pv.testRule({ type: String(m.kind), value: m.value, times: m.times, gapMs: m.gapMs, wake: m.wake }, m.label);
    else if (m.type === 'pavlokTest') pv.send(String(m.kind), m.value, 'テスト');
  });
  ws.on('close', () => { leave(ws); if (ws._kw) setTimeout(kwSync, 50); setTimeout(() => { if (pageCount() === 0) armAutoQuit(AUTO_QUIT_SEC, 'ページが閉じられた'); }, 100); if (pv.isArmedBy(ws)) pv.disarm('ページとの接続が切れたため'); if (mc.isArmedBy(ws)) mc.disarm('ページとの接続が切れたため'); });
  ws.on('error', () => leave(ws));
});

// 想定外のエラーが起きても、中継全体(TikTokとの接続)が止まらないようにする
process.on('uncaughtException', (e) => log(`想定外のエラー(続行します): ${e?.stack || e}`));
process.on('unhandledRejection', (e) => log(`想定外のエラー(続行します): ${e?.stack || e}`));
let RESTARTING = false;
process.on('SIGINT', async () => {
  try { hk.stop(); } catch (e) {}
  try { kw.stop(); } catch (e) {}
  try { mon.stop(); } catch (e) {}
  log('終了します');
  pv.disarm('終了'); mc.disarm('終了');
  for (const room of rooms.values()) { try { room.conn?.disconnect?.(); } catch {} }
  if (mcsrv.running()) { log('Minecraftサーバーを停止しています(ワールドを保存します)…'); await mcsrv.stop(); }
  if (RESTARTING) {
    try {
      const script = fileURLToPath(import.meta.url);
      const args = [script, ...ARGS.filter((a) => a !== '--open')];
      const env = { ...process.env, PAVLOK_CODE: PV_CODE, RELAY_START_DELAY_MS: '1500' };
      if (OPEN_PAGE && !process.env.AUTO_QUIT_SEC) env.AUTO_QUIT_SEC = String(AUTO_QUIT_SEC);   // 自動終了の設定も引きつぐ
      const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true, env, cwd: path.dirname(script) });
      child.unref();
      log('新しい中継プログラムを起動しました');
    } catch (e) { log(`再起動に失敗しました: ${e?.message || e}`); }
  }
  process.exit(0);
});
