// STEモバイルコントローラーに、このパソコンからつないで、イベント(トリガー)を発動するモジュール。
// STEのモバイルコントローラーは、パソコン側のSTE(ポート 7704)にWebSocketでつなぎ、
//   {type:'handshake',clientType:'mobile-controller',userId,key} を送ったあと、
//   {type:'command',action:'preset.runEvent',payload:{presetId,eventId,eventIndex,multiplier},requestId} で発動します。
import { WebSocket as WsClient } from 'ws';

const PRIVATE = /^(localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|\[?::1\]?)$/i;
// イベント名を探す: 名前らしい項目を優先し、ID・アドレス・画像などは避ける(日本語を含む文字を優先)
const BAD_KEY = /(^|_)(id|uid|uuid)$|Id$|^_|url|uri|icon|image|img|thumb|sound|audio|color|colour|game|preset|created|updated|time|date|trigger.?type|multiplier/i;
const GOOD_KEY = /name|title|label/i;
const RAND_ID = /^[a-z0-9]{6,32}$/i;
const CJK = /[\u3040-\u30ff\u3400-\u9fff\uff00-\uffef]/;
function evName(e, i) {
  const c = [];
  const walk = (o, key, d) => {
    if (typeof o === 'string') {
      const v = o.trim(); if (!v || v.length > 40) return;
      let sc = 0;
      if (GOOD_KEY.test(key)) sc += 10;
      if (BAD_KEY.test(key)) sc -= 20;
      if (CJK.test(v)) sc += 5;
      if (RAND_ID.test(v) && /\d/.test(v) && !CJK.test(v)) sc -= 20;
      if (/^https?:|[\\/]/.test(v)) sc -= 20;
      c.push([sc, v]);
    } else if (o && typeof o === 'object' && d < 3) for (const [k, v] of Object.entries(o)) walk(v, k, d + 1);
  };
  walk(e, '', 0);
  c.sort((a, b) => b[0] - a[0]);
  return c.length && c[0][0] > -10 ? c[0][1] : `イベント${i}`;
}
const evKind = (e) => { const t = e && (e.trigger || e.triggerType || e.type); return String(typeof t === 'object' && t ? (t.type || t.kind || '') : t || '').slice(0, 20); };

export function createSteMobile({ log, onState }) {
  let link = null, ws = null, acked = false, timer = null, delay = 5000, stopped = true;
  let preset = null, presets = [], err = '', seq = 0, rawLogged = false;
  const pending = new Map();

  const events = () => (preset && Array.isArray(preset.events) ? preset.events : []);
  const state = () => ({
    type: 'steState', linked: !!link, connected: acked, error: err, host: link ? link.host : '',
    preset: preset ? String(preset.name || '') : '',
    events: events().slice(0, 200).map((e, i) => ({ i, name: evName(e, i).slice(0, 40), kind: evKind(e), raw: (() => { try { return JSON.stringify(e).slice(0, 240); } catch { return ''; } })() })),
  });
  const push = () => { try { onState(state()); } catch {} };
  const failAll = (m) => { for (const p of pending.values()) { clearTimeout(p.t); p.res({ ok: false, error: m }); } pending.clear(); };

  function parse(url) {
    let u; try { u = new URL(String(url || '').trim()); } catch { return { error: 'リンクの形が正しくありません' }; }
    const host = (u.searchParams.get('ip') || u.hostname || '').trim();
    const id = u.searchParams.get('id') || '', key = u.searchParams.get('key') || '';
    if (!host || !id || !key) return { error: 'リンクに id / key / ip が入っていません(STEのモバイルコントローラーのリンクを、そのまま貼ってください)' };
    if (!PRIVATE.test(host)) return { error: '接続先が、家の中のアドレスではありません(192.168.x.x など)' };
    return { host, id, key, port: 7704 };
  }

  function open() {
    if (!link || stopped) return;
    try { ws && ws.terminate(); } catch {}
    acked = false;
    let w;
    try { w = new WsClient(`ws://${link.host}:${link.port}`, { handshakeTimeout: 8000 }); } catch (e) { err = String(e.message || e); push(); return; }
    ws = w;
    w.on('open', () => { w.send(JSON.stringify({ type: 'handshake', clientType: 'mobile-controller', userId: link.id, key: link.key })); });
    w.on('message', (d) => {
      let m; try { m = JSON.parse(String(d)); } catch { return; }
      const t = m && m.type, p = (m && m.payload) || null;
      if (t === 'handshake_ack') { if (m.ok) { acked = true; err = ''; delay = 5000; log(`STEモバイル ✔ つながりました (${link.host})`); push(); } else { err = '接続を断られました(リンクの key が古い可能性があります)'; push(); } }
      else if (t === 'error') { err = String(m.error || 'STEからエラー'); push(); }
      else if (t === 'selected_preset') {
        preset = p; if (preset && !rawLogged && events()[0]) { rawLogged = true; log('STEモバイル イベントの項目: ' + Object.keys(events()[0]).join(',') + ' / 例: ' + JSON.stringify(events()[0]).slice(0, 300)); }
        push();
      }
      else if (t === 'presets_list') presets = Array.isArray(p) ? p : [];
      else if (t === 'preset.runEvent.result' || t === 'command_ack' || t === 'command_error') {
        const pd = pending.get(m.requestId); if (!pd) return;
        clearTimeout(pd.t); pending.delete(m.requestId);
        const ok = t !== 'command_error' && !(p && p.ok === false);
        pd.res({ ok, error: (p && p.error) || (ok ? '' : '失敗しました') });
      }
    });
    const down = (why) => {
      acked = false; failAll(why);
      if (w !== ws) return;
      push();
      if (!link || stopped) return;
      clearTimeout(timer); timer = setTimeout(open, delay); delay = Math.min(delay * 2, 60000);
    };
    w.on('close', (code) => {
      if (code === 4001 || code === 4002 || code === 4003) { err = '接続を断られました(リンクの key が古いようです。STEのモバイルコントローラーのリンクを取り直してください)'; stopped = true; log('STEモバイル ✖ ' + err); acked = false; failAll(err); push(); return; }
      if (!err) err = 'STEにつながりません(STEを起動して、同じネットワークにいるか確認してください)';
      down(err);
    });
    w.on('error', () => { /* closeで処理する */ });
  }

  return {
    state,
    setLink(url) {
      const same = link && url && url === link.url;
      if (!url) { link = null; stopped = true; clearTimeout(timer); try { ws && ws.terminate(); } catch {} ws = null; acked = false; preset = null; err = ''; push(); return { ok: true }; }
      if (same && (acked || (ws && ws.readyState <= 1)) ) { push(); return { ok: true }; }
      const r = parse(url);
      if (r.error) { err = r.error; push(); return { ok: false, error: r.error }; }
      link = { ...r, url }; stopped = false; err = ''; delay = 5000; rawLogged = false; open(); push();
      return { ok: true };
    },
    async run(ref, mult) {
      if (!link) return { ok: false, error: 'STEモバイルのリンクが、まだ設定されていません' };
      if (!acked || !ws || ws.readyState !== 1) return { ok: false, error: 'STEにつながっていません' };
      const list = events(); let idx = -1;
      const r = String(ref ?? '').trim();
      if (/^\d+$/.test(r)) idx = Number(r);
      else { idx = list.findIndex((e, i) => evName(e, i) === r); if (idx < 0) idx = list.findIndex((e, i) => evName(e, i).includes(r)); }
      const ev = list[idx];
      if (!ev) return { ok: false, error: `STEにイベント「${r}」がありません` };
      const requestId = `zinova-${Date.now()}-${seq++}`;
      return new Promise((res) => {
        const t = setTimeout(() => { pending.delete(requestId); res({ ok: false, error: 'STEから返事がありません' }); }, 15000);
        pending.set(requestId, { res, t });
        try {
          ws.send(JSON.stringify({ type: 'command', action: 'preset.runEvent', requestId, payload: { presetId: (preset && preset._id) || null, eventId: ev.id || ev._id || null, eventIndex: idx, multiplier: Math.max(1, Math.min(100, Math.round(+mult) || 1)) } }));
        } catch (e) { clearTimeout(t); pending.delete(requestId); res({ ok: false, error: String(e.message || e) }); }
      }).then((x) => ({ ...x, name: evName(ev, idx) }));
    },
  };
}
