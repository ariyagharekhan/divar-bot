// ربات قیمت آیفون دیوار — هر ساعت روی GitHub اجرا می‌شه
// ۱) آگهی‌های تازه‌ی مدل‌ها رو از کل ایران جمع می‌کنه  ۲) جزئیات (رنگ، حافظه، باتری، هشدارها) رو می‌خونه
// ۳) قیمت بازار ۷ روز اخیر کل ایران رو حساب می‌کنه  ۴) فرصت‌های خرید شهر همدان رو به تلگرام می‌فرسته
// ۵) ساعت ۹ صبح و ۸ شب گزارش قیمت می‌فرسته
'use strict';
const fs = require('fs');
const path = require('path');
const L = require('./lib');
const { faToEn, norm, sleep, fmt, esc, median, mean, quantile, detectFromTitle, daysFromMeta, parseBattery, parseRegister, normColor, colorFromText, parseSignals, SHOPISH } = L;

const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
const DATA = path.join(__dirname, 'data');
const TOKEN = process.env.TELEGRAM_TOKEN || '';
const CHAT_ENV = process.env.TELEGRAM_CHAT_ID || '';
const FORCE_REPORT = process.env.FORCE_REPORT === 'true';
const DRY = process.env.DRY_RUN === 'true'; // برای تست: چیزی به تلگرام نمی‌فرسته
const DAY = 864e5, HOUR = 36e5;
const NOW = Date.now();
const T0 = Date.now();
const TIME_BUDGET = 38 * 60e3; // بعد از این مدت، کار نیمه‌تموم می‌مونه برای اجرای بعدی
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ---------- ذخیره‌سازی ----------
const load = (name, def) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, name), 'utf8')); } catch { return def; } };
const save = (name, v) => { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(path.join(DATA, name), JSON.stringify(v)); };
const ads = load('ads.json', {});            // token → آگهی
const state = load('state.json', {});
state.since ||= {}; state.alerted ||= {}; state.reports ||= {};
const history = load('history.json', []);    // عکس‌های لحظه‌ای قیمت برای مقایسه
let sold = load('sold.json', []);            // آگهی‌های همدان که ناپدید شدن
const firstRun = !state.firstRunDone;

// ---------- شبکه ----------
async function http(url, opt = {}, tries = 4) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { ...opt, headers: { 'User-Agent': UA, Accept: 'application/json', ...(opt.headers || {}) }, signal: AbortSignal.timeout(25000) });
      if (r.status === 429 || r.status >= 500) { await sleep(4000 * (i + 1)); continue; }
      return r;
    } catch { await sleep(4000 * (i + 1)); }
  }
  return null;
}

const modelLabel = (bm) => bm.replace(/^apple\s+/, '').replace('iphone', 'iPhone').replace(/\bpro\b/, 'Pro').replace(/\bmax\b/, 'Max').replace(/\bplus\b/, 'Plus');
const MODEL_ORDER = CFG.models.map(modelLabel);
const EXCLUDE = CFG.exclude.map(norm);
const excluded = (t) => { const n = norm(t); return EXCLUDE.some((w) => n.includes(w)); };
const strHash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
const stoLabel = (v) => (!v || v === '؟' ? '؟' : /TB/.test(v) ? v : v + 'GB');

// ================= ۱) جستجو =================
function upsert(tok, d, bm) {
  const price = +faToEn(d.middle_description_text || '').replace(/[^0-9]/g, '') || 0;
  const wi = d.action?.payload?.web_info || {};
  const bottom = d.bottom_description_text || '';
  let a = ads[tok];
  const isNew = !a;
  if (!a) a = ads[tok] = { tok, first: NOW };
  if (a.p && price && price < a.p) { a.dropBy = (a.pmax || a.p) - price; a.droppedAt = NOW; }
  if (price) a.pmax = Math.max(a.pmax || 0, price);
  a.t = d.title || a.t || '';
  a.p = price;
  a.c = d.top_description_text || a.c || 'نامشخص';
  a.city = wi.city_persian || (bottom.match(/(?:\sدر\s|ارسال از\s)(.+)$/) || [])[1] || a.city || '؟';
  a.dist = wi.district_persian || a.dist || '';
  a.shop = a.shop || /^ارسال از/.test(bottom);
  a.last = NOW;
  a.m = modelLabel(bm);
  delete a.gone;
  if (!a.det) {
    const g = detectFromTitle(a.t);
    a.s = g.storage;
    a.col = colorFromText(a.t, '') || '؟';
    const sg = parseSignals(a.t);
    a.flags = sg.flags; a.urg = sg.urgent; a.nego = sg.nego;
  }
  return isNew;
}

async function searchModel(bm) {
  const since = state.since[bm] || NOW - CFG.marketDays * DAY;
  const body = {
    city_ids: [],
    search_data: {
      form_data: { data: { category: { str: { value: 'mobile-phones' } }, brand_model: { repeated_string: { value: [bm] } } } },
      server_payload: { '@type': 'type.googleapis.com/widgets.SearchData.ServerPayload', additional_form_data: { data: { sort: { str: { value: 'sort_date' } } } } },
    },
  };
  let pages = 0, seen = 0, fresh = 0, ok = false;
  // اجرای اول فقط ۱-۲ روز اخیر رو می‌گیره (وگرنه خیلی طول می‌کشه)؛ میانگین ۷ روزه طی چند روز کامل می‌شه
  const cap = firstRun ? (CFG.firstRunPages || 20) : CFG.maxPagesPerModel;
  while (pages < cap && Date.now() - T0 < TIME_BUDGET * 0.6) {
    const r = await http('https://api.divar.ir/v8/postlist/w/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r || !r.ok) { log('search failed', bm, r && r.status); break; }
    const j = await r.json();
    ok = true; pages++;
    for (const w of j.list_widgets || []) {
      if (w.widget_type !== 'POST_ROW') continue;
      const d = w.data || {};
      const tok = d.token || d.action?.payload?.token;
      if (!tok) continue;
      seen++;
      if (upsert(tok, d, bm)) fresh++;
    }
    const pd = j.pagination?.data;
    const last = pd?.last_post_date ? Date.parse(pd.last_post_date) : null;
    if (!j.pagination?.has_next_page || !pd) break;
    if (last && last < since - 20 * 60e3) break; // به آگهی‌هایی رسیدیم که دفعه‌ی قبل دیده بودیم
    body.pagination_data = pd;
    await sleep(300);
  }
  if (ok) state.since[bm] = NOW;
  return { pages, seen, fresh, ok };
}

// ================= ۲) جزئیات آگهی =================
async function detail(a) {
  const r = await http('https://api.divar.ir/v8/posts-v2/web/' + a.tok);
  if (!r) return 'err';
  if (r.status === 404 || r.status === 410) return 'gone';
  if (!r.ok) return 'err';
  let j; try { j = await r.json(); } catch { return 'err'; }
  const rows = {}, descs = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (o.widget_type === 'UNEXPANDABLE_ROW' && o.data?.title) rows[o.data.title] = o.data.value;
    if (o.widget_type === 'DESCRIPTION_ROW' && o.data?.text) descs.push(o.data.text);
    for (const k in o) if (o[k] && typeof o[k] === 'object') walk(o[k]);
  };
  walk(j);
  if (!descs.length && !Object.keys(rows).length) return 'gone';
  const meta = descs.find((d) => /انتشار آگهی|آخرین نردبان/.test(d)) || '';
  const desc = descs.filter((d) => d !== meta).sort((x, y) => y.length - x.length)[0] || '';
  const sto = faToEn(rows['حافظهٔ داخلی'] || rows['حافظه داخلی'] || '').match(/(\d+)\s*(گیگ|ترا)/);
  if (sto) a.s = sto[2] === 'ترا' ? sto[1] + 'TB' : sto[1];
  else if (!a.s || a.s === '؟') a.s = detectFromTitle(a.t + ' ' + desc).storage;
  a.col = normColor(rows['رنگ']) || colorFromText(a.t, desc) || '؟';
  a.bat = parseBattery(desc);
  a.reg = parseRegister(desc, a.t);
  const sg = parseSignals(a.t + ' ' + desc);
  a.flags = sg.flags; a.urg = sg.urgent; a.nego = sg.nego;
  a.shopish = !a.shop && SHOPISH.test(norm(desc));
  const dk = norm(desc).replace(/[^\u0600-\u06FFa-z0-9]/g, '');
  a.dk = dk.length > 60 ? strHash(dk.slice(0, 200)) : null;
  const pubLine = meta.split('\n').find((l) => /انتشار/.test(l)) || '';
  const pub = daysFromMeta(pubLine);
  if (pub != null) a.pubTs = NOW - pub * DAY;
  a.det = NOW;
  return 'ok';
}

// ================= ۳) قیمت بازار =================
const segKey = (a) => `${a.m}|${a.s}|${a.col}|${a.c}`;
const groupBy = (list, f) => { const g = {}; for (const r of list) (g[f(r)] ||= []).push(r); return g; };
function marketPool() {
  const base = Object.values(ads).filter((a) => !a.gone && a.p > 0 && NOW - a.last <= CFG.marketDays * DAY && a.c !== 'نیازمند تعمیر' && !excluded(a.t));
  const out = [];
  for (const g of Object.values(groupBy(base, segKey))) {
    if (g.length < 5) { out.push(...g); continue; }
    const s = g.map((a) => a.p).sort((x, y) => x - y);
    const q1 = quantile(s, 0.25), q3 = quantile(s, 0.75), iqr = q3 - q1;
    out.push(...g.filter((a) => a.p >= q1 - 1.5 * iqr && a.p <= q3 + 1.5 * iqr));
  }
  // یه بار دیگه برای هر مدل (بدون رنگ و حافظه) که قیمت‌های خیلی پرت حذف بشن
  const out2 = [];
  for (const g of Object.values(groupBy(out, (a) => `${a.m}|${a.c}`))) {
    if (g.length < 8) { out2.push(...g); continue; }
    const s = g.map((a) => a.p).sort((x, y) => x - y);
    const q1 = quantile(s, 0.25), q3 = quantile(s, 0.75), iqr = q3 - q1;
    out2.push(...g.filter((a) => a.p >= q1 - 2 * iqr && a.p <= q3 + 2 * iqr));
  }
  return out2;
}
function buildMarket(pool) {
  const Lv = (sto, col, cond) => ({ sto, col, cond, f: (a) => [a.m, sto ? a.s : '', col ? a.col : '', cond ? a.c : ''].join('|') });
  const levels = [Lv(1, 1, 1), Lv(1, 1, 0), Lv(0, 1, 1), Lv(1, 0, 1), Lv(0, 1, 0), Lv(1, 0, 0), Lv(0, 0, 1), Lv(0, 0, 0)];
  const ok = (lv, a) => (!lv.sto || (a.s && a.s !== '؟')) && (!lv.col || (a.col && a.col !== '؟'));
  const maps = levels.map((lv) => groupBy(pool.filter((a) => ok(lv, a)), lv.f));
  const slopes = {};
  for (const [m, g] of Object.entries(groupBy(pool, (a) => a.m))) {
    const pts = g.filter((a) => typeof a.bat === 'number');
    if (pts.length < 10) continue;
    const mx = mean(pts.map((a) => a.bat)), my = mean(pts.map((a) => a.p));
    const sxx = pts.reduce((t, a) => t + (a.bat - mx) ** 2, 0);
    if (!sxx) continue;
    const slope = pts.reduce((t, a) => t + (a.bat - mx) * (a.p - my), 0) / sxx;
    slopes[m] = Math.max(0, Math.min(slope, my * 0.02));
  }
  return (a) => {
    for (const lv of levels) {
      if (!ok(lv, a)) continue;
      const seg = maps[levels.indexOf(lv)][lv.f(a)];
      if (!seg || seg.length < 5) continue;
      let exp = median(seg.map((x) => x.p));
      const bats = seg.map((x) => x.bat).filter((b) => typeof b === 'number');
      if (slopes[a.m] && typeof a.bat === 'number' && bats.length >= 3) exp += slopes[a.m] * (a.bat - median(bats));
      if (a.bat === 'تعویض' && slopes[a.m]) exp -= slopes[a.m] * 5;
      return { exp, n: seg.length, basis: [lv.col ? 'هم‌رنگ' : '', lv.sto ? 'هم‌حافظه' : '', lv.cond ? 'هم‌وضعیت' : ''].filter(Boolean).join('، ') };
    }
    return null;
  };
}

// ================= تلگرام =================
async function tg(method, payload, isForm = false) {
  if (!TOKEN || DRY) { if (DRY) log('[DRY telegram]', method, isForm ? '(file)' : String(payload.text || payload.caption || '').slice(0, 300)); return { ok: true }; }
  const url = `https://api.telegram.org/bot${TOKEN}/${method}`;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, isForm ? { method: 'POST', body: payload } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const j = await r.json();
      if (j.ok) return j;
      if (j.parameters?.retry_after) { await sleep(j.parameters.retry_after * 1000 + 500); continue; }
      log('telegram error', method, j.description); return j;
    } catch (e) { log('telegram fail', e.message); await sleep(2000); }
  }
  return null;
}
// ---------- اعضا: صاحب ربات + کسایی که صاحب ربات تأییدشون کرده ----------
state.subs ||= []; state.pending ||= {}; state.pinned ||= {};
async function owner() {
  if (CHAT_ENV) return String(CHAT_ENV);
  if (state.chatId) return state.chatId;
  if (!TOKEN) return null;
  const j = await tg('getUpdates', { limit: 100 });
  const msg = (j?.result || []).map((u) => u.message).find((m) => m && m.chat?.type === 'private');
  if (msg) { state.chatId = String(msg.chat.id); log('owner chat found'); return state.chatId; }
  log('⚠️ هنوز کسی به ربات پیام نداده. توی تلگرام ربات رو باز کن و /start بزن.');
  return null;
}
async function members() {
  const o = await owner();
  return [...new Set([o, ...state.subs].filter(Boolean))];
}
// پیام‌هایی که به ربات رسیده: درخواست عضویت، تأیید، حذف
async function processUpdates() {
  if (!TOKEN || DRY) return [];
  const o = await owner(); if (!o) return [];
  const j = await tg('getUpdates', { offset: state.updOffset || 0, limit: 100, allowed_updates: ['message'] });
  const approved = [];
  for (const u of j?.result || []) {
    state.updOffset = u.update_id + 1;
    const m = u.message; if (!m || m.chat?.type !== 'private') continue;
    const id = String(m.chat.id), text = (m.text || '').trim();
    const name = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') + (m.from?.username ? ` (@${m.from.username})` : '');
    if (id === o) {
      let mm;
      if ((mm = text.match(/^\/ok\s+(-?\d+)/))) {
        const t = mm[1];
        if (!state.subs.includes(t)) state.subs.push(t);
        const who = state.pending[t]?.name || t; delete state.pending[t];
        approved.push(t);
        await tg('sendMessage', { chat_id: o, text: `✅ ${who} عضو شد. از این به بعد همه‌ی پیام‌ها براش هم میره.` });
        await tg('sendMessage', { chat_id: t, text: '✅ عضویتت تأیید شد! از این به بعد لیست قیمت روزانه و فرصت‌های خرید برات میاد. لیست امروز هم همین الان میاد.' });
      } else if ((mm = text.match(/^\/(del|remove)\s+(-?\d+)/))) {
        state.subs = state.subs.filter((x) => x !== mm[2]);
        delete state.pinned[mm[2]];
        await tg('sendMessage', { chat_id: o, text: `🗑 ${mm[2]} از اعضا حذف شد.` });
      } else if (/^\/(members|list)/.test(text)) {
        await tg('sendMessage', { chat_id: o, text: state.subs.length ? '👥 اعضا:\n' + state.subs.map((x) => `${state.names?.[x] || ''} ${x} — حذف: /del ${x}`).join('\n') : 'هنوز عضوی جز خودت نیست.' });
      }
      continue;
    }
    if (state.subs.includes(id)) { if (/^\/start/.test(text)) await tg('sendMessage', { chat_id: id, text: 'تو عضو هستی ✅ پیام‌ها خودکار برات میان.' }); continue; }
    if (/^\/start/.test(text) && !state.pending[id]) {
      state.pending[id] = { name, ts: Date.now() };
      (state.names ||= {})[id] = name;
      await tg('sendMessage', { chat_id: id, text: '👋 سلام! درخواست عضویتت برای مدیر ربات فرستاده شد. بعد از تأیید، لیست قیمت و فرصت‌های خرید برات میاد.' });
      await tg('sendMessage', { chat_id: o, text: `👤 ${name} می‌خواد عضو ربات بشه.\nبرای تأیید این دستور رو برای ربات بفرست:\n/ok ${id}`, reply_markup: { inline_keyboard: [[{ text: '📋 کپی دستور تأیید', copy_text: { text: `/ok ${id}` } }]] } });
    }
  }
  return approved;
}
function splitParts(text) {
  const parts = []; let cur = '';
  for (const block of text.split('\n\n')) { if ((cur + '\n\n' + block).length > 3900) { parts.push(cur); cur = block; } else cur = cur ? cur + '\n\n' + block : block; }
  if (cur) parts.push(cur);
  return parts;
}
// ارسال برای همه‌ی اعضا (یا فقط کسایی که مشخص شده). خروجی: شناسه‌ی اولین پیام برای هر نفر
async function send(text, markup, to) {
  const targets = to || await members();
  const first = {};
  for (const id of targets.length ? targets : (DRY ? ['dry'] : [])) {
    const parts = splitParts(text);
    for (let i = 0; i < parts.length; i++) {
      const body = { chat_id: id, text: parts[i], parse_mode: 'HTML', disable_web_page_preview: true };
      if (markup && i === parts.length - 1) body.reply_markup = markup;
      const r = await tg('sendMessage', body);
      if (i === 0 && r?.result?.message_id) first[id] = r.result.message_id;
      await sleep(350);
    }
  }
  return first;
}
// پین کردن لیست قیمت امروز و برداشتن پین قبلی (برای هر نفر جدا)
async function pinReport(first) {
  if (state.pinnedId && state.chatId && !state.pinned[state.chatId]) { state.pinned[state.chatId] = state.pinnedId; delete state.pinnedId; }
  for (const [id, msgId] of Object.entries(first || {})) {
    if (state.pinned[id]) await tg('unpinChatMessage', { chat_id: id, message_id: state.pinned[id] });
    const r = await tg('pinChatMessage', { chat_id: id, message_id: msgId, disable_notification: true });
    if (r?.ok) state.pinned[id] = msgId;
  }
}
async function sendFile(name, content, caption, to) {
  const targets = to || await members();
  if (DRY) { save('_dry_' + name, content); return tg('sendDocument', { caption }, true); }
  for (const id of targets) {
    const fd = new FormData();
    fd.append('chat_id', id); fd.append('caption', caption); fd.append('parse_mode', 'HTML');
    fd.append('document', new Blob(['\ufeff' + content], { type: 'text/csv' }), name);
    await tg('sendDocument', fd, true);
  }
}

// ---------- قالب پیام‌ها ----------
const M = (toman) => (Math.round(toman / 1e5) / 10).toLocaleString('fa-IR');
const specs = (a) => [a.c, stoLabel(a.s) !== '؟' ? stoLabel(a.s) : '', a.col !== '؟' ? a.col : '', typeof a.bat === 'number' ? '🔋' + a.bat.toLocaleString('fa-IR') + '٪' : a.bat === 'تعویض' ? '🔋تعویضی' : '', a.reg === 'دارد' ? 'رجیستر ✓' : a.reg === 'ندارد' ? 'بدون رجیستر' : ''].filter(Boolean).join(' · ');
const hiddenShop = (a) => !a.shop && (a.shopish || (a.dupN || 0) >= 2);
const badges = (a) => [
  a.dropBy > 0 ? `📉 ${M(a.dropBy)} میلیون کم کرده` : '',
  a.pubTs && NOW - a.pubTs >= 14 * DAY ? `⌛ ${fmt((NOW - a.pubTs) / DAY)} روزه مونده` : '',
  a.urg ? '⏱ فوری' : '', a.nego === 'قابل مذاکره' ? '💬 قابل مذاکره' : a.nego === 'مقطوع' ? 'مقطوع' : '',
  ...(a.flags || []).map((f) => '⚠️ ' + f),
  a.deal > 35 ? '⚠️ خیلی ارزون؛ مشکوک' : '',
  a.shop ? '🏬 فروشگاه' : hiddenShop(a) ? '🏪 احتمالاً فروشگاه' : '👤 شخصی',
  a.dupN ? `🔁 متن تکراری در ${fmt(a.dupN + 1)} آگهی` : '',
].filter(Boolean).join(' · ');
function offer(a) {
  let o = a.p * 0.95;
  if (a.exp) o = Math.min(o, a.exp * (1 - CFG.margin / 100));
  o = Math.max(o, a.p * 0.88);
  return Math.floor(o / 5e5) * 5e5;
}
function dealMsg(a, kind) {
  const url = `https://divar.ir/v/${a.tok}`;
  const msg = `سلام وقت بخیر. آگهی «${a.t}» رو دیدم، هنوز موجوده؟ اگه روی ${M(offer(a))} میلیون تومان توافق کنیم، امروز نقدی و حضوری برمی‌دارم.`;
  return `${kind === 'drop' ? '📉 <b>کاهش قیمت</b> — ' : '🔥 '}<b>${esc(a.m)}</b> — <b>${fmt(a.deal)}٪ زیر بازار</b>\n` +
    `💰 <b>${M(a.p)} میلیون</b> (بازار ایران ≈ ${M(a.exp)} میلیون، از ${fmt(a.expN)} آگهی ${esc(a.basis || 'هم‌مدل')})\n` +
    `${esc(specs(a))}\n📍 ${esc(a.city)}${a.dist ? '، ' + esc(a.dist) : ''}\n${esc(badges(a))}\n` +
    `<a href="${url}">${esc(a.t)}</a>\n💬 پیشنهاد قیمت: <b>${M(offer(a))} میلیون</b>`;
}
function dealButtons(a) {
  const msg = `سلام وقت بخیر. آگهی «${a.t}» رو دیدم، هنوز موجوده؟ اگه روی ${M(offer(a))} میلیون تومان توافق کنیم، امروز نقدی و حضوری برمی‌دارم.`;
  return { inline_keyboard: [[{ text: '🔗 دیدن آگهی', url: `https://divar.ir/v/${a.tok}` }, { text: '📋 کپی پیام پیشنهادی', copy_text: { text: msg.slice(0, 256) } }]] };
}

// ================= ۴) فرصت‌های همدان =================
function findDuplicates(pool) {
  for (const g of Object.values(groupBy(pool.filter((a) => a.dk), (a) => a.dk))) for (const a of g) a.dupN = g.length - 1;
}

// ================= ۵) گزارش =================
function tehranNow(ts = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tehran', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(new Date(ts)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24 };
}
const condOrder = ['کارکرده', 'در حد نو', 'نو'];
function snapshot(pool) {
  const snap = {};
  for (const [k, g] of Object.entries(groupBy(pool, (a) => `${a.m}|${a.c}`))) if (g.length >= 3) snap[k] = Math.round(median(g.map((a) => a.p)) / 1e5) / 10;
  for (const [k, g] of Object.entries(groupBy(pool.filter((a) => a.s && a.s !== '؟'), (a) => `${a.m}|${a.s}|${a.c}`))) if (g.length >= 3) snap[k] = Math.round(median(g.map((a) => a.p)) / 1e5) / 10;
  return snap;
}
function pctBadge(cur, old) {
  if (old == null || !cur) return '';
  const d = (cur - old) / old * 100;
  if (Math.abs(d) < 1) return '';
  return ` ${d > 0 ? '▲' : '▼'}${fmt(Math.abs(d))}٪`;
}
const stoNum = (s) => (/TB/.test(s) ? 1024 * parseInt(s) : parseInt(s) || 0);
async function sendReport(pool, estimate, deals, tNow, to) {
  const snap = snapshot(pool);
  const prev = [...history].reverse().find((h) => NOW - h.ts >= 20 * HOUR && NOW - h.ts <= 40 * HOUR);
  const week = [...history].reverse().find((h) => NOW - h.ts >= 6.5 * DAY && NOW - h.ts <= 8 * DAY);
  const city = CFG.dealCity;
  const k = 1 - CFG.margin / 100;
  // ---- پیام ۱ (پین می‌شه): لیست قیمت — میانگین بازار و قیمت خرید
  const dateFa = new Date().toLocaleDateString('fa-IR', { timeZone: 'Asia/Tehran', weekday: 'long', day: 'numeric', month: 'long' });
  const lines = [`📋 <b>لیست قیمت آیفون — ${dateFa}</b>\nقیمت بازار کل ایران (میانه‌ی ${fmt(CFG.marketDays)} روز اخیر) ← <b>قیمت خرید تو</b> (${fmt(CFG.margin)}٪ سود)\nبه میلیون تومان · ▲▼ = تغییر نسبت به دیروز`];
  const cell = (list, key) => {
    if (list.length < 3) return null;
    const med = median(list.map((a) => a.p));
    return `${M(med)} ← <b>${M(med * k)}</b>${pctBadge(med / 1e6, prev?.snap?.[key])}`;
  };
  const byModel = groupBy(pool, (a) => a.m);
  for (const m of MODEL_ORDER) {
    const g = byModel[m]; if (!g || g.length < 3) continue;
    const rows = [];
    const stos = Object.entries(groupBy(g.filter((a) => a.s && a.s !== '؟'), (a) => a.s)).filter(([, l]) => l.length >= 4).sort((x, y) => stoNum(x[0]) - stoNum(y[0]));
    const parts = (list, keyBase) => ['کارکرده', 'در حد نو'].map((c) => { const v = cell(list.filter((a) => a.c === c), `${keyBase}|${c}`); return v ? `${c === 'کارکرده' ? 'کارکرده' : 'درحدنو'} ${v}` : null; }).filter(Boolean).join(' · ');
    if (stos.length) for (const [st, l] of stos) { const t = parts(l, `${m}|${st}`); if (t) rows.push(`  ${stoLabel(st)}: ${t}`); }
    if (!rows.length) { const t = parts(g, m); if (t) rows.push(`  ${t}`); }
    if (rows.length) lines.push(`📱 <b>${esc(m)}</b>\n${rows.join('\n')}`);
  }
  const first = await send(lines.join('\n\n'), null, to);
  await pinReport(first);

  // ---- پیام ۲: همدان
  const h = [];
  const active = deals.filter((a) => !(a.flags || []).length && a.deal <= 35 && !hiddenShop(a)).sort((x, y) => y.deal - x.deal);
  h.push(`🔥 <b>فرصت‌های فعال ${esc(city)}</b>: ${fmt(active.length)} مورد` + (active.length ? '\n' + active.slice(0, 10).map((a) => `• <a href="https://divar.ir/v/${a.tok}">${esc(a.m)} ${esc(stoLabel(a.s) !== '؟' ? stoLabel(a.s) : '')} ${esc(a.col !== '؟' ? a.col : '')}</a> — ${M(a.p)} (${fmt(a.deal)}٪ زیر بازار)`).join('\n') : ''));
  const sold24 = sold.filter((x) => NOW - x.ts <= DAY);
  if (sold24.length) h.push(`✅ <b>فروش‌رفته‌های ${esc(city)} در ۲۴ ساعت گذشته</b> (تخمینی): ${fmt(sold24.length)}\n` + Object.entries(groupBy(sold24, (x) => x.m)).map(([m, l]) => `• ${esc(m)}: ${fmt(l.length)} عدد، میانه ${M(median(l.map((x) => x.p)))}`).join('\n'));
  await send(h.join('\n\n'), null, to);

  // فایل کامل: مدل × حافظه × رنگ × وضعیت
  const rows = [['مدل', 'حافظه', 'رنگ', 'وضعیت', 'تعداد', 'میانه (تومان)', 'میانگین (تومان)', 'کمترین', 'بیشترین', 'خرید پیشنهادی', 'میانگین باتری', 'میانه دیروز', 'میانه هفته قبل']];
  const full = groupBy(pool, (a) => `${a.m}|${a.s}|${a.col}|${a.c}`);
  const keys = Object.keys(full).sort((x, y) => MODEL_ORDER.indexOf(x.split('|')[0]) - MODEL_ORDER.indexOf(y.split('|')[0]) || full[y].length - full[x].length);
  for (const k of keys) {
    const g = full[k]; if (g.length < 2) continue;
    const [m, s, col, c] = k.split('|');
    const p = g.map((a) => a.p); const bats = g.map((a) => a.bat).filter((b) => typeof b === 'number');
    const med = median(p);
    rows.push([m, stoLabel(s), col, c, g.length, Math.round(med), Math.round(mean(p)), Math.min(...p), Math.max(...p), Math.round(med * (1 - CFG.margin / 100)), bats.length ? Math.round(mean(bats)) : '', prev?.snap?.[`${m}|${c}`] ? prev.snap[`${m}|${c}`] * 1e6 : '', week?.snap?.[`${m}|${c}`] ? week.snap[`${m}|${c}`] * 1e6 : '']);
  }
  const csv = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  await sendFile(`iphone-prices-${tNow.date}-${tNow.hour}.csv`, csv, '📎 جدول کامل به تفکیک حافظه و رنگ (با اکسل باز کن)', to);
  return snap;
}

// ================= اجرا =================
(async () => {
  log(`start — ${Object.keys(ads).length} ads in memory, first run: ${firstRun}`);
  const approvedNow = await processUpdates(); // درخواست‌های عضویت و تأییدها
  // ۱) جستجو
  let okModels = 0, freshTotal = 0;
  for (const bm of CFG.models) {
    const r = await searchModel(bm);
    if (r.ok) okModels++;
    freshTotal += r.fresh;
    log(`${modelLabel(bm)}: ${r.pages} pages, ${r.seen} seen, ${r.fresh} new`);
    await sleep(300);
  }
  if (!okModels) {
    log('❌ divar did not respond');
    if ((state.failCount = (state.failCount || 0) + 1) === 3) await send('⚠️ دیوار ۳ بار پشت سر هم جواب نداد. اگه ادامه پیدا کرد، ممکنه دیوار سرورهای GitHub رو بسته باشه.');
    save('state.json', state); process.exit(0);
  }
  state.failCount = 0;

  // ۲) جزئیات — اول همدان، بعد جدیدترین‌ها
  const city = CFG.dealCity;
  const todo = Object.values(ads).filter((a) => !a.det && !a.gone && a.p > 0 && !excluded(a.t) && NOW - a.last <= CFG.marketDays * DAY)
    .sort((x, y) => (y.city === city) - (x.city === city) || y.last - x.last || y.first - x.first)
    .slice(0, CFG.maxDetailsPerRun);
  let done = 0, gone = 0, errRow = 0;
  for (const a of todo) {
    if (Date.now() - T0 > TIME_BUDGET * 0.85) break;
    const r = await detail(a);
    if (r === 'ok') { done++; errRow = 0; }
    if (r === 'gone') { a.gone = NOW; gone++; errRow = 0; }
    if (r === 'err' && ++errRow >= 6) { log('too many errors from divar, pausing details until next run'); break; }
    await sleep(250);
  }
  log(`details: ${done} read, ${gone} gone, ${todo.length - done - gone} left for next run`);

  // آگهی‌های همدان که این بار دیده نشدن: هنوز هستن یا فروش رفتن؟
  const toCheck = Object.values(ads).filter((a) => a.city === city && !a.gone && a.last < NOW && NOW - a.last <= CFG.marketDays * DAY && NOW - (a.chk || 0) > 6 * HOUR).slice(0, 80);
  for (const a of toCheck) {
    if (Date.now() - T0 > TIME_BUDGET) break;
    a.chk = NOW;
    const r = await detail(a);
    if (r === 'gone') { a.gone = NOW; sold.push({ tok: a.tok, m: a.m, s: a.s, col: a.col, c: a.c, p: a.p, t: a.t, ts: NOW }); }
    await sleep(250);
  }
  sold = sold.filter((x) => NOW - x.ts <= 30 * DAY);

  // ۳) بازار
  const pool = marketPool();
  findDuplicates(Object.values(ads).filter((a) => !a.gone && NOW - a.last <= CFG.marketDays * DAY));
  const estimate = buildMarket(pool);

  // ۴) فرصت‌های همدان
  const deals = [];
  for (const a of Object.values(ads)) {
    if (a.city !== city || a.gone || !a.p || NOW - a.last > CFG.marketDays * DAY || excluded(a.t) || a.c === 'نیازمند تعمیر') continue;
    const e = estimate(a);
    if (!e) continue;
    a.exp = e.exp; a.expN = e.n; a.basis = e.basis; a.deal = (e.exp - a.p) / e.exp * 100;
    if (a.deal >= CFG.minDeal) deals.push(a);
  }
  const fresh = deals.filter((a) => !state.alerted[a.tok] || a.p < state.alerted[a.tok] * 0.98);
  log(`hamadan deals: ${deals.length} active, ${fresh.length} to alert`);
  if (firstRun) {
    const good = deals.filter((a) => !(a.flags || []).length && a.deal <= 35 && !hiddenShop(a)).sort((x, y) => y.deal - x.deal);
    await send(`✅ <b>ربات قیمت دیوار راه افتاد!</b>\nهر ساعت آگهی‌های ${fmt(CFG.models.length)} مدل آیفون رو توی کل ایران بررسی می‌کنم و فرصت‌های خرید ${esc(city)} رو همین‌جا می‌فرستم. گزارش قیمت: ساعت ${CFG.reportHours.map((h) => fmt(h)).join(' و ')}.\n\nالان ${fmt(Object.keys(ads).length)} آگهی جمع شد و ${fmt(good.length)} فرصت خوب توی ${esc(city)} هست:`);
    for (const a of good.slice(0, 5)) { await send(dealMsg(a, 'new'), dealButtons(a)); await sleep(400); }
    for (const a of deals) state.alerted[a.tok] = a.p;
  } else {
    for (const a of fresh.sort((x, y) => y.deal - x.deal).slice(0, 15)) {
      await send(dealMsg(a, state.alerted[a.tok] ? 'drop' : 'new'), dealButtons(a));
      state.alerted[a.tok] = a.p;
      await sleep(400);
    }
  }

  // ۵) گزارش ۹ صبح و ۸ شب
  const tNow = tehranNow();
  let snapDone = false;
  // آخرین نوبت گزارش که وقتش رسیده (امروز یا دیشب). اگه GitHub سر ساعت اجرا نکرد، اولین اجرای بعدی می‌فرستتش
  const yest = tehranNow(NOW - DAY);
  const slots = [...CFG.reportHours.map((h) => ({ key: `${yest.date}-${h}`, past: true, h })), ...CFG.reportHours.map((h) => ({ key: `${tNow.date}-${h}`, past: h <= tNow.hour, h }))].filter((x) => x.past);
  const latest = slots[slots.length - 1];
  if (FORCE_REPORT || (latest && !state.reports[latest.key])) {
    const snap = await sendReport(pool, estimate, deals, tNow);
    if (latest) state.reports[latest.key] = NOW;
    snapDone = true;
    history.push({ ts: NOW, snap });
  }
  // عضوهای تازه‌تأییدشده لیست امروز رو همین الان می‌گیرن
  if (approvedNow.length && !snapDone) await sendReport(pool, estimate, deals, tNow, approvedNow);
  if (!snapDone && (!history.length || NOW - history[history.length - 1].ts > 6 * HOUR)) history.push({ ts: NOW, snap: snapshot(pool) });

  // ۶) نظافت و ذخیره
  for (const [k, a] of Object.entries(ads)) if (NOW - a.last > 12 * DAY || (a.gone && NOW - a.gone > 3 * DAY)) delete ads[k];
  for (const [k, v] of Object.entries(state.alerted)) if (!ads[k]) delete state.alerted[k];
  for (const k of Object.keys(state.reports)) if (NOW - state.reports[k] > 10 * DAY) delete state.reports[k];
  for (const a of Object.values(ads)) { delete a.exp; delete a.expN; delete a.basis; delete a.deal; delete a.dupN; }
  state.firstRunDone = true;
  state.lastRun = NOW;
  save('ads.json', ads);
  save('state.json', state);
  save('history.json', history.filter((h) => NOW - h.ts <= 35 * DAY));
  save('sold.json', sold);
  const summary = `ads in memory: ${Object.keys(ads).length} · new this run: ${freshTotal} · market pool (7d): ${pool.length} · hamadan deals: ${deals.length} · time: ${Math.round((Date.now() - T0) / 1000)}s`;
  log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
})().catch(async (e) => {
  console.error(e);
  try { save('ads.json', ads); save('state.json', state); } catch {}
  process.exit(1);
});
