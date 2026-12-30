#!/usr/bin/env node
/*
 * 每月檢查用的「固定比對清單」：從 data.js 列出每筆已驗證優惠要在官方頁面找的關鍵字
 * （回饋率、到期日、店名、上限），下載官方頁面後逐項搜尋，並擷取找到處的官方原文。
 *
 * 用法（在 repo 根目錄）：
 *   node check_list.js run [輸出資料夾]   下載所有官方頁面並比對，結果寫到 <資料夾>/result.json（預設 ./check-out）
 *   node check_list.js recheck <sourceUrl> [輸出資料夾]   重新下載單一頁面再比對一次（有變動時用）
 * 需要 Node 18 以上與 curl；PDF 需要 python3 + pypdf。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const src = fs.readFileSync(path.join(__dirname, 'data.js'), 'utf8');
const D = new Function(`${src}; return { DEFAULT_OFFERS, PROGRAMS, CARDS, CATEGORIES };`)();

/* ---------- 關鍵字 ---------- */
const MERCHANT = {}, VIA = {};
D.CATEGORIES.forEach((c) => c.merchants.forEach((m) => {
  if (m.via) VIA[m.id] = m.via; // 以「一般餐廳」等類別適用、官方頁不會列店名 → 改比對該類別
  const first = m.name.split(/\s+/)[0]; // 「ChatGPT 訂閱」也接受「ChatGPT」
  MERCHANT[m.id] = [...new Set([m.name, ...(first.length >= 3 ? [first] : []), ...(m.aliases || [])])];
}));

const pctAlts = (r) => { const s = String(r); return Number.isInteger(r) ? [s, `${s}.0`] : [s]; };
function dateAlts(d) {
  if (!d) return [];
  const [y, m, dd] = d.split('-').map(Number);
  const out = [];
  [y, y - 1911].forEach((Y) => {
    [[m, dd], [String(m).padStart(2, '0'), String(dd).padStart(2, '0')]].forEach(([M, DD]) => {
      out.push(`${Y}/${M}/${DD}`, `${Y}.${M}.${DD}`, `${Y}-${M}-${DD}`, `${Y}年${M}月${DD}日`);
    });
  });
  return [...new Set(out)];
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rx = {
  pct: (r) => new RegExp(`(?<![\\d.])(?:${pctAlts(r).map(esc).join('|')})%`),
  num: (n) => new RegExp(`(?<![\\d.,])(?:${esc(String(n))}|${esc(Number(n).toLocaleString('en-US'))})(?![\\d])`),
  any: (alts) => new RegExp(alts.map((a) => esc(norm(a))).join('|'), 'i'),
};

/** 每筆要找的關鍵字群組：每群組找到任一即可 */
function keysOfOffer(o) {
  const k = [];
  if (o.totalRate) k.push({ type: 'rate', what: `回饋率 ${o.totalRate}%`, re: rx.pct(o.totalRate) });
  if (o.endDate) k.push({ what: `到期日 ${o.endDate}`, re: rx.any(dateAlts(o.endDate)) });
  [...new Set((o.merchantIds || []).map((id, _, all) => (all.includes(VIA[id]) ? VIA[id] : id)))].forEach((id) => { if (MERCHANT[id]) k.push({ type: 'merchant', what: `通路 ${MERCHANT[id][0]}`, re: rx.any(MERCHANT[id]) }); });
  if (o.rewardCap && o.rewardCap.amount) k.push({ what: `上限 ${o.rewardCap.amount}`, re: rx.num(o.rewardCap.amount) });
  return k;
}
/** 台北今天日期（雲端主機是 UTC） */
const taipeiToday = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const ended = (o, today) => !!o.endDate && o.endDate < today;
/** 已到期、且 data.js 還沒有下一期（id 加 -20xx…）的項目：改查官方有沒有公告新期間 */
function renewals(today = taipeiToday()) {
  const base = (o) => o.id.replace(/-20\d\d[a-z]\d$/, ''); // 去掉期別（-2027h1、-2027q1），同一優惠的不同期視為同一筆
  const all = D.DEFAULT_OFFERS.filter((o) => o.status === 'verified' && o.sourceUrl);
  return all.filter((o) => ended(o, today) && !all.some((x) => x !== o && base(x) === base(o) && !ended(x, today)))
    .map((o) => ({ id: o.id, title: o.title, url: o.sourceUrl, endDate: o.endDate, rate: o.totalRate }));
}
/** 頁面中晚於 endDate 的日期（西元或民國），附前後文 */
function laterDates(text, endDate) {
  const out = [], seen = new Set();
  for (const m of text.matchAll(/(?<!\d)(20\d\d|1[12]\d)[年/.-](\d{1,2})[月/.-](\d{1,2})(?!\d)/g)) {
    const y = +m[1] < 1000 ? +m[1] + 1911 : +m[1];
    if (+m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) continue;
    const d = `${y}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    if (d <= endDate || seen.has(d)) continue;
    seen.add(d);
    out.push({ date: d, quote: text.slice(Math.max(0, m.index - 60), m.index + 60) });
    if (out.length >= 8) break;
  }
  return out;
}
/** 要比對的清單：已到期的不列（避免 1/1、7/1 換期時誤報找不到） */
function items(today = taipeiToday()) {
  const list = D.DEFAULT_OFFERS.filter((o) => o.status === 'verified' && o.sourceUrl && !ended(o, today))
    .map((o) => ({ id: o.id, title: o.title, url: o.sourceUrl, keys: keysOfOffer(o) }));
  const m = D.PROGRAMS.taipeiMetro, c = D.PROGRAMS.cpcJcard;
  if (m && m.status === 'verified') list.push({ id: 'prog:taipeiMetro', title: m.name, url: m.sourceUrl,
    keys: m.tiers.map((t) => ({ what: `${t.minTrips} 次起 ${t.rate}%`, re: rx.pct(t.rate) })) });
  if (c && c.status === 'verified') list.push({ id: 'prog:cpcJcard', title: c.name, url: c.sourceUrl, keys: [
    { what: `每公升折 ${c.fuelDiscountPerLiter}`, re: rx.num(c.fuelDiscountPerLiter) },
    { what: `儲值紅利 ${c.topupBonusRate}%`, re: rx.pct(c.topupBonusRate) },
    { what: `儲值門檻 ${c.topupMin}`, re: rx.num(c.topupMin) }] });
  D.CARDS.forEach((cd) => { if (cd.foreignFeeSource) list.push({ id: `fee:${cd.id}`, title: `${cd.shortName || cd.name} 海外手續費`, url: cd.foreignFeeSource,
    keys: [{ what: `手續費 ${cd.defaultForeignFeeRate}%`, re: rx.pct(cd.defaultForeignFeeRate) }] }); });
  return list;
}

/* ---------- 下載與轉文字 ---------- */
/** 動態頁改讀原始內容 */
function rawUrl(u) {
  if (/^https:\/\/www\.cathay-cube\.com\.tw\/[^?#]*[^/.?#]+$/.test(u) && !/\.\w{2,5}$/.test(u)) return `${u}.model.json`; // CUBE 頁面動態載入，改讀 model.json
  const t = u.match(/mkp\.taishinbank\.com\.tw\/TsCms\/WebMarketing\?id=([\w-]+)/);
  if (t) return `https://mkp.taishinbank.com.tw/TsCms/marketing/expose/${t[1]}/index.html`;
  return u;
}
function norm(s) {
  return String(s)
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n))
    .replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)) // 全形轉半形（％、數字、英文）
    .replace(/\\[nrt]/g, ' ')
    .replace(/\s+/g, '');
}
async function fetchText(url, outDir, tag) {
  const real = rawUrl(url);
  // 用 curl 下載（會走環境的 proxy 設定；Node 內建 fetch 不會）
  const raw = path.join(outDir, `${tag}.raw`);
  const code = execFileSync('curl', ['-sL', '-A', 'Mozilla/5.0', '--max-time', '60', '-o', raw, '-w', '%{http_code}', real], { encoding: 'utf8' }).trim();
  if (code !== '200') throw new Error(`HTTP ${code}`);
  const buf = fs.readFileSync(raw);
  const isPdf = /\.pdf(\?|$)/i.test(real) || buf.slice(0, 4).toString() === '%PDF';
  let text;
  if (isPdf) {
    const f = path.join(outDir, `${tag}.pdf`);
    fs.writeFileSync(f, buf);
    const py = process.platform === 'win32' ? 'python' : 'python3';
    text = execFileSync(py, ['-c', "import sys,pypdf;sys.stdout.reconfigure(encoding='utf-8');print(''.join(p.extract_text() or '' for p in pypdf.PdfReader(sys.argv[1]).pages))", f], { encoding: 'utf8', maxBuffer: 64 << 20 });
  } else text = buf.toString('utf8');
  const n = norm(text);
  fs.writeFileSync(path.join(outDir, `${tag}.txt`), n);
  if (n.length < 200) throw new Error(`內容太少（${n.length} 字），可能是動態載入`);
  return { real, text: n };
}
const snippet = (text, i, len) => text.slice(Math.max(0, i - 30), i + len + 30);

/* ---------- 比對 ---------- */
async function check(urls, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const all = items();
  const byUrl = new Map();
  const want = (url) => { if (!urls || urls.includes(url)) return byUrl.get(url) || byUrl.set(url, []).get(url); return null; };
  all.forEach((it) => { const l = want(it.url); if (l) l.push(it); });
  const ren = renewals().filter((r) => want(r.url));
  const results = [], pages = [], renewed = [];
  let n = 0;
  for (const [url, its] of byUrl) {
    const tag = `page${String(++n).padStart(2, '0')}`;
    let page;
    try { page = await fetchText(url, outDir, tag); pages.push({ url, raw: rawUrl(url), file: `${tag}.txt`, ok: true }); }
    catch (e) {
      pages.push({ url, raw: rawUrl(url), ok: false, error: e.message });
      ren.filter((r) => r.url === url).forEach((r) => renewed.push({ ...r, fetched: false, laterDates: [] }));
      its.forEach((it) => results.push({ id: it.id, title: it.title, url, fetched: false, allFound: false, found: [], missing: it.keys.map((k) => k.what) }));
      continue;
    }
    ren.filter((r) => r.url === url).forEach((r) => renewed.push({ ...r, file: `${tag}.txt`, fetched: true, laterDates: laterDates(page.text, r.endDate) }));
    its.forEach((it) => {
      const found = [], missing = [];
      const rate = it.keys.find((k) => k.type === 'rate');
      it.keys.forEach((k) => {
        const m = page.text.match(k.re);
        if (!m) { missing.push(k.what); return; }
        const f = { what: k.what, quote: snippet(page.text, m.index, m[0].length) };
        if (k.type === 'merchant' && rate) {
          // 店名附近 200 字內是否有同樣的回饋率（同一頁常有很多個 3%，這段才是真正的佐證）
          const g = new RegExp(k.re.source, 'gi');
          let mm;
          f.rateNearby = false;
          while ((mm = g.exec(page.text))) {
            const a = Math.max(0, mm.index - 200), w = page.text.slice(a, mm.index + 200), r = w.match(rate.re);
            if (r) { const lo = Math.min(mm.index, a + r.index), hi = Math.max(mm.index + mm[0].length, a + r.index + r[0].length); f.rateNearby = true; f.nearQuote = page.text.slice(Math.max(0, lo - 20), hi + 20); break; }
          }
        }
        found.push(f);
      });
      // 建議原文：有店名 → 用「店名附近有同樣回饋率」那段；沒有店名 → 用回饋率那段
      const ms = found.filter((f) => 'rateNearby' in f), hasMerchant = it.keys.some((k) => k.type === 'merchant');
      let strong = false, suggestedEvidence = '';
      if (hasMerchant && rate) { const n = ms.find((f) => f.rateNearby); strong = !!n; suggestedEvidence = n ? n.nearQuote : ''; }
      else if (hasMerchant) { const f = found.find((x) => x.what.startsWith('通路')); strong = !!f && missing.length === 0; suggestedEvidence = f ? f.quote : ''; }
      else { const f = found[0]; strong = !!f && missing.length === 0; suggestedEvidence = f ? f.quote : ''; }
      results.push({ id: it.id, title: it.title, url, file: `${tag}.txt`, fetched: true, allFound: missing.length === 0, strong, suggestedEvidence, found, missing });
    });
  }
  const out = { checkedAt: new Date().toISOString(), pages, results, renewals: renewed };
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(out, null, 2));
  const ok = results.filter((r) => r.allFound).length;
  const st = results.filter((r) => r.allFound && r.strong).length;
  console.log(`頁面 ${pages.filter((p) => p.ok).length}/${pages.length} 讀取成功；${results.length} 項中 ${ok} 項關鍵字全部找到，其中 ${st} 項有可靠原文（strong）`);
  results.filter((r) => r.allFound && !r.strong).forEach((r) => console.log(`  ${r.id}：關鍵字都有，但店名附近沒有同樣回饋率，需人工找原文`));
  pages.filter((p) => !p.ok).forEach((p) => console.log(`  讀不到：${p.url}（${p.error}）`));
  results.filter((r) => !r.allFound && r.fetched).forEach((r) => console.log(`  ${r.id}：找不到 ${r.missing.join('、')}`));
  renewed.forEach((r) => console.log(`  已到期待查新公告 ${r.id}（到 ${r.endDate}）：${!r.fetched ? '頁面讀不到' : r.laterDates.length ? `頁面有較晚的日期 ${r.laterDates.map((d) => d.date).join('、')}` : '頁面沒有較晚的日期'}`));
  console.log(`詳細結果：${path.join(outDir, 'result.json')}`);
  return out;
}

if (require.main === module) {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === 'run') check(null, a || 'check-out').catch((e) => { console.error(e); process.exit(1); });
  else if (cmd === 'recheck' && a) check([a], b || 'check-recheck').catch((e) => { console.error(e); process.exit(1); });
  else if (cmd === 'list') items().forEach((it) => console.log(`${it.id}\t${it.keys.map((k) => k.what).join('、')}\t${it.url}`));
  else console.log('用法：node check_list.js run [資料夾] | recheck <sourceUrl> [資料夾] | list');
}
module.exports = { items, renewals, laterDates, norm, dateAlts, rawUrl };
