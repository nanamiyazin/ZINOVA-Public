// STE(Streamtoearn)の画像・効果音を取ってきて、フォルダ(ste-assets)に元のまま保存するモジュール。
// 同じファイルは、保存済みなら、STEには接続せずに、保存したファイルを返します(交信をできるだけ減らすため)。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const CT = { png: 'image/png', webp: 'image/webp', gif: 'image/gif', jpg: 'image/jpeg', jpeg: 'image/jpeg', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', json: 'application/json' };
const ctOf = (f) => CT[String(f).split('.').pop().toLowerCase()] || 'application/octet-stream';
// Windowsで使えない文字だけ置き換える(元の名前をできるだけ残す)
const safeName = (n) => String(n).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 150) || 'file';
const baseOf = (u) => { try { return decodeURIComponent(new URL(u).pathname.split('/').pop()); } catch { return 'file'; } };

export function createSteStore(dir) {
  const idxFile = path.join(dir, '_index.json');
  let idx = {};
  try { idx = JSON.parse(readFileSync(idxFile, 'utf8')) || {}; } catch { idx = {}; }
  const saveIdx = () => { try { writeFileSync(idxFile, JSON.stringify(idx, null, 1)); } catch {} };
  return {
    dir,
    // url: 取ってくるアドレス / fetchFn: (url)=>Promise<{buf, ct}> / isData: 毎回新しく取るもの(プリセットのJSON)
    async get(url, fetchFn, isData = false) {
      if (!isData && idx[url] && existsSync(path.join(dir, idx[url]))) {   // 保存済み: STEには接続しない
        const f = idx[url];
        return { buf: readFileSync(path.join(dir, f)), ct: ctOf(f), cached: true, file: f };
      }
      const r = await fetchFn(url);
      try {
        mkdirSync(dir, { recursive: true });
        let name = isData ? 'preset-' + safeName(baseOf(url)) + '.json' : safeName(baseOf(url));
        if (!isData && Object.entries(idx).some(([k, v]) => v === name && k !== url)) {   // 同じ名前で、別のアドレスのファイルがある
          const h = createHash('sha1').update(url).digest('hex').slice(0, 6);
          name = h + '_' + name;
        }
        writeFileSync(path.join(dir, name), r.buf);
        if (!isData) { idx[url] = name; saveIdx(); }
      } catch { /* 保存できなくても、取ったものは返す */ }
      return { buf: r.buf, ct: r.ct, cached: false };
    },
  };
}
