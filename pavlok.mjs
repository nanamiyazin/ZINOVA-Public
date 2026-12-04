// Pavlok への刺激送信と、安全装置(上限・間隔・1日の回数・有効化・自動解除)をまとめたモジュール。
// 外部ライブラリには依存しません(Node.js 18以上の fetch を使います)。
import { timingSafeEqual } from 'node:crypto';

const TYPES = ['zap', 'vibe', 'beep'];
const clampInt = (v, a, b) => Math.max(a, Math.min(b, Math.round(Number(v) || 0)));

// 「Bearer 」が付いていても、付いていなくても使えるようにする(付いていれば取り除く。前後の空白や引用符も取る)
const normKey = (s) => String(s ?? '').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^bearer\s+/i, '').trim();
const KEY_RE = /^[\x21-\x7e]{8,512}$/;   // 空白・改行を含まない文字だけ(ヘッダーの書き換え対策)

// HTTPの番号から、考えられる原因を日本語で返す
export function hintFor(status) {
  if (status === 401 || status === 403) return 'APIキーが正しくない、または期限切れの可能性があります';
  if (status === 404) return '送信先のURL、またはデバイスの登録を確認してください';
  if (status === 422) return '送る内容がPavlokに受け付けられませんでした';
  if (status === 429) return '送りすぎです。しばらく待ってください';
  if (status >= 500) return 'Pavlok側の不具合の可能性があります';
  return '';
}

export function createPavlok(opt = {}) {
  const o = {
    key: '',
    url: 'https://api.pavlok.com/api/v5/stimulus/send',
    max: 30,            // zap の強さの上限(1〜100)
    cooldownMs: 15000,  // 刺激と刺激の最短間隔
    wakeVibe: 20,       // zap の直前に送る「起こす」バイブの強さ(1〜100。0で送らない)。デバイスが眠っていて、1回目の zap を取りこぼすのを防ぐ
    wakeMs: 600,        // 「起こす」バイブのあと、zap を送るまでの待ち(ミリ秒)
    armMs: 2 * 3600e3,  // 「有効」にしてから自動で解除されるまでの時間
    fetch: globalThis.fetch,
    now: () => Date.now(),
    log: () => {},
    onChange: () => {},
    onResult: () => {},
    ...opt,
  };
  if (!o.url) o.url = 'https://api.pavlok.com/api/v5/stimulus/send';   // 環境変数が空(undefined)のとき、初期値が消えないように
  if (!o.fetch) o.fetch = globalThis.fetch;
  o.max = clampInt(o.max, 1, 100);
  o.key = normKey(o.key);
  if (o.key && !KEY_RE.test(o.key)) o.key = '';
  // APIキーは複数持てます(それぞれ名前とオン/オフ付き)。メモリの中だけで保持します
  const keys = o.key ? [{ id: 'env', name: '環境変数', key: o.key, on: true }] : [];
  const hasKey = () => keys.some((k) => k.on && k.key);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const st = { gen: 0, armedBy: null, armedAt: 0, timer: null, rules: [], last: 0, day: '', count: 0, fails: 0, lockUntil: 0 };

  const today = () => { const d = new Date(o.now()); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
  const rollDay = () => { const d = today(); if (st.day !== d) { st.day = d; st.count = 0; } };
  const norm = (n) => String(n ?? '').slice(0, 80).toLowerCase().replace(/\s+/g, '');
  let lastNote = 0;
  const note = (message) => { o.log('Pavlok: ' + message); const t = o.now(); if (t - lastNote > 3000) { lastNote = t; o.onResult({ ok: false, message }); } };   // 反応しなかった理由を、ログとページに出す(3秒に1回まで)
  const res = (ok, message) => { const r = { ok, message }; o.onResult(r); return r; };

  function state() {
    rollDay();
    return {
      type: 'pavlokState',
      available: hasKey(),
      keys: keys.map((k) => ({ id: k.id, name: k.name, on: k.on })),
      armed: !!st.armedBy,
      armedAt: st.armedAt,
      armMinutes: Math.round(o.armMs / 60000),
      max: o.max,
      cooldown: Math.round(o.cooldownMs / 1000),
      used: st.count,
    };
  }

  function setRules(arr) {
    const out = [];
    if (Array.isArray(arr)) {
      for (const r of arr.slice(0, 300)) {
        if (!r || !TYPES.includes(r.type)) continue;
        const names = (Array.isArray(r.names) ? r.names : []).map((n) => norm(n)).filter(Boolean);
        if (!names.length) continue;
        out.push({ names, label: String(r.label ?? '').slice(0, 40), type: r.type, value: clampInt(r.value, 1, 100), times: clampInt(r.times || 1, 1, 99), gapMs: clampInt(r.gapMs, 0, 60000), wake: r.wake == null ? undefined : clampInt(r.wake, 0, 100) });
      }
    }
    st.rules = out;
    o.log(`Pavlokのルールを更新しました(${out.length} 件)`);
  }

  function disarm(reason = '') {
    clearTimeout(st.timer);
    st.gen++;   // 送っている途中の連続送信も止める
    const was = !!st.armedBy;
    st.armedBy = null;
    st.armedAt = 0;
    if (was) o.log(`Pavlokを無効にしました${reason ? `(${reason})` : ''}`);
    o.onChange();
  }

  function checkCode(code, expected) {
    if (o.now() < st.lockUntil) return { ok: false, message: 'コードを間違えすぎました。1分待ってからやり直してください' };
    const a = Buffer.from(String(code)), b = Buffer.from(String(expected));
    const ok = a.length === b.length && timingSafeEqual(a, b);
    if (!ok) {
      if (++st.fails >= 5) { st.fails = 0; st.lockUntil = o.now() + 60000; }
      return { ok: false, message: '接続コードが違います' };
    }
    st.fails = 0;
    return { ok: true };
  }

  // ページから渡されたAPIキーの一覧を、メモリの中だけに置く(ファイルには書きません)
  // key を省略した項目は、同じ id の既存のキーをそのまま使います
  function setKeys(code, expected, list) {
    const c = checkCode(code, expected);
    if (!c.ok) return c;
    if (!Array.isArray(list)) return { ok: false, message: 'キーの一覧が正しくありません' };
    const next = [], skipped = [];
    for (const x of list.slice(0, 8)) {
      if (!x || typeof x !== 'object') continue;
      const id = String(x.id || '').replace(/[^\w-]/g, '').slice(0, 32);
      if (!id || next.some((n) => n.id === id)) continue;
      const name = String(x.name || '').replace(/[\r\n]/g, ' ').trim().slice(0, 30) || `キー${next.length + 1}`;
      const prev = keys.find((k) => k.id === id);
      let key = typeof x.key === 'string' && normKey(x.key) ? normKey(x.key) : prev?.key || '';
      if (!key) { skipped.push(name); continue; }
      if (!KEY_RE.test(key)) return { ok: false, message: `「${name}」のAPIキーの形式が正しくありません(空白や改行を含まない8文字以上)` };
      next.push({ id, name, key, on: x.on !== false });
    }
    keys.length = 0;
    keys.push(...next);
    if (!hasKey()) disarm('オンのキーが無くなったため');
    o.log(`PavlokのAPIキーを受け取りました(${keys.length}件・オン ${keys.filter((k) => k.on).length}件。メモリの中だけで使います)`);
    o.onChange();
    return { ok: true, message: `APIキーを中継プログラムに渡しました(${keys.length}件、オン ${keys.filter((k) => k.on).length}件)${skipped.length ? ` / キー未入力のため除外: ${skipped.join('、')}` : ''}` };
  }
  function setWake(w) { o.wakeVibe = clampInt(w, 0, 100); }   // 電撃の前に送る、デバイスを起こすバイブの強さ(0で送らない)
  function clearKey() {
    keys.length = 0;
    disarm('キーを消したため');
    o.log('PavlokのAPIキーを消しました');
    o.onChange();
  }
  // 上限・間隔・1日の回数を変える(接続コードが必要)。間隔 0 は「間隔なし」
  function setLimits(code, expected, l = {}) {
    const c = checkCode(code, expected);
    if (!c.ok) return c;
    o.max = clampInt(l.max, 1, 100);
    o.cooldownMs = clampInt(l.cooldownSec, 0, 600) * 1000;
    o.log(`Pavlokの制限を変更: zap上限 ${o.max} / 間隔 ${o.cooldownMs / 1000}秒`);
    o.onChange();
    return { ok: true, message: `制限を反映しました(zap上限 ${o.max} ・ 間隔 ${o.cooldownMs ? o.cooldownMs / 1000 + '秒' : 'なし'} ・ 1日の上限なし)` };
  }

  function arm(who, code, expected) {
    if (!hasKey()) return { ok: false, message: 'オンになっているAPIキーがありません(ページの「APIキー」から設定してください)' };
    const c = checkCode(code, expected);
    if (!c.ok) return c;
    clearTimeout(st.timer);
    st.armedBy = who;
    st.armedAt = o.now();
    if (o.armMs > 0) st.timer = setTimeout(() => disarm('時間切れ'), o.armMs);   // 0なら自動解除なし
    st.timer?.unref?.();
    o.log('Pavlokを有効にしました');
    o.onChange();
    return { ok: true, message: o.armMs > 0 ? `有効にしました(${Math.round(o.armMs / 60000)}分後に自動で無効になります)` : '有効にしました(「無効にする」を押すまで続きます)' };
  }

  // 1つのキーに送る
  async function post(k, kind, v, why) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 8000);
    try {
      const r = await o.fetch(o.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${k.key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ stimulus: { stimulusType: kind, stimulusValue: v } }),
        signal: ac.signal,
      });
      if (!r.ok) {
        const body = (await r.text().catch(() => '')).slice(0, 200).replace(/\s+/g, ' ');
        o.log(`Pavlok API エラー(${k.name}) ${r.status}: ${body}`);
        return { ok: false, name: k.name, text: `Pavlokから拒否されました(HTTP ${r.status}): ${hintFor(r.status)}${body ? ` / 返事: ${body}` : ''}` };
      }
      o.log(`Pavlokに送信(${k.name}): ${kind} ${v}${why ? `(${why})` : ''}`);
      return { ok: true, name: k.name, text: `${kind} ${v} を送りました${why ? `(${why})` : ''}` };
    } catch (e) {
      return { ok: false, name: k.name, text: `Pavlokに送れませんでした: ${e?.name === 'AbortError' ? '時間切れ' : e?.message || e}` };
    } finally {
      clearTimeout(t);
    }
  }

  async function send(kind, value, why = '', opt = {}) {
    const targets = keys.filter((k) => k.on && k.key);
    if (!targets.length) return res(false, 'オンになっているAPIキーがありません');
    if (!st.armedBy) return res(false, '有効になっていません(接続コードで有効にしてください)');
    if (!TYPES.includes(kind)) return res(false, '刺激の種類が正しくありません');
    const now = o.now();
    rollDay();
    const wait = o.cooldownMs - (now - st.last);
    if (!opt.skipCooldown && o.cooldownMs > 0 && wait > 0) return res(false, `間隔制限中のため送りません(あと${Math.ceil(wait / 1000)}秒)`);
    const v = kind === 'zap' ? clampInt(value, 1, o.max) : clampInt(value, 1, 100);
    if (!opt.wake) st.last = now;
    if (kind === 'zap' && !opt.wake) st.count++;
    const outs = await Promise.all(targets.map((k) => post(k, kind, v, why)));
    const okN = outs.filter((x) => x.ok).length;
    if (!okN && kind === 'zap') st.count--;
    o.onChange();
    const multi = targets.length > 1;
    return res(okN > 0, outs.map((x) => (multi ? `${x.name}: ${x.ok ? '✔' : '✖'} ` : '') + x.text).join(' / '));
  }

  // ルールどおりに送る(回数と、1回ごとの間隔はギフトごとの設定)
  async function burst(rule, who) {
    const gen = st.gen;
    const wv = rule.wake == null ? o.wakeVibe : rule.wake;
    if (rule.type === 'zap' && wv > 0 && st.armedBy && !(o.cooldownMs > 0 && o.cooldownMs - (o.now() - st.last) > 0)) {   // zap の前に、短いバイブでデバイスを起こす(間隔制限で zap が送られないときは、送らない)
      const w = await send('vibe', clampInt(wv, 1, 100), `${who} の前に、デバイスを起こす`, { skipCooldown: true, wake: true });
      if (gen !== st.gen || !st.armedBy) return;
      if (w.ok) await sleep(clampInt(o.wakeMs, 0, 5000));
    }
    for (let i = 0; i < rule.times; i++) {
      if (gen !== st.gen || !st.armedBy) return;   // 緊急停止・無効化されたら、残りは送らない
      const r = await send(rule.type, rule.value, rule.times > 1 ? `${who} ${i + 1}/${rule.times}` : who, { skipCooldown: i > 0 });
      if (!r.ok) return;
      if (i < rule.times - 1 && rule.gapMs > 0) await sleep(rule.gapMs);
    }
  }
  async function onGift(g) {
    if (!g?.giftName) return;
    if (!st.armedBy) return note(`「${g.giftName}」が届きましたが、Pavlokが有効になっていないため送りません(ページの「有効にする」を押してください)`);
    const n = norm(g.giftName);
    const rule = st.rules.find((r) => r.names.includes(n));
    if (!rule) return note(`「${g.giftName}」が届きましたが、Pavlokの一覧にオンの同名ギフトがありません(登録 ${st.rules.length} 件)`);
    note(`「${g.giftName}」が届いたので、「${rule.label || '?'}」の設定で ${rule.type} を送ります`);
    await burst(rule, `${g.nickname || 'guest'} の ${g.giftName}`);
  }
  // ギフトごとの設定のテスト(そのギフトが届いたときと同じ送り方)
  async function testRule(r, label = '') {
    if (!r || !TYPES.includes(r.type)) return res(false, '刺激の種類が正しくありません');
    const rule = { type: r.type, value: clampInt(r.value, 1, 100), times: clampInt(r.times || 1, 1, 99), gapMs: clampInt(r.gapMs, 0, 60000), wake: r.wake == null ? undefined : clampInt(r.wake, 0, 100) };
    await burst(rule, `テスト${label ? ' ' + String(label).slice(0, 40) : ''}`);
  }

  return { state, setRules, setWake, arm, disarm, send, onGift, setKeys, setLimits, clearKey, testRule, isArmedBy: (w) => st.armedBy === w };
}
