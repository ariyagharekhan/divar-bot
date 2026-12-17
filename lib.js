// توابع مشترک: تبدیل عدد، تاریخ شمسی، باتری، رجیستری، رنگ، هشدارها (از همون اسکریپت مرورگر)
'use strict';
const faToEn = (s) => String(s ?? '').replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const norm = (s) => faToEn(s).toLowerCase().replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/‌/g, ' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => Math.round(n).toLocaleString('fa-IR');
const fmtM = (n) => (Math.round(n * 10) / 10).toLocaleString('fa-IR') + ' میلیون';
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const quantile = (s, q) => { const p = (s.length - 1) * q, b = Math.floor(p); return s[b] + ((s[b + 1] ?? s[b]) - s[b]) * (p - b); };
const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

const NUM_WORDS = { 'یازده': 11, 'دوازده': 12, 'سیزده': 13, 'چهارده': 14, 'پانزده': 15, 'پونزده': 15, 'شانزده': 16, 'هفده': 17 };
const STORAGE = new Set(['16', '32', '64', '128', '256', '512']);
function detectFromTitle(title) {
  let t = norm(title);
  for (const [w, n] of Object.entries(NUM_WORDS)) t = t.replace(new RegExp(w, 'g'), ' ' + n + ' ');
  t = t.replace(/(\d)([؀-ۿ])/g, '$1 $2').replace(/([؀-ۿ])(\d)/g, '$1 $2')
    .replace(/(iphone|ایفون|آیفون)/g, ' $1 ')
    .replace(/پرو\s*مکس|pro\s*max|promax/g, ' PROMAX ')
    .replace(/پرو|\bpro\b/g, ' PRO ').replace(/مینی|\bmini\b/g, ' MINI ')
    .replace(/پلاس|\bplus\b/g, ' PLUS ').replace(/اولترا|الترا|\bultra\b/g, ' ULTRA ')
    .replace(/\bfe\b/g, ' FE ').replace(/لایت|\blite\b/g, ' LITE ');
  const tok = t.split(/[\s,./\-_|()،:+]+/).filter(Boolean);
  let num = null, storage = null;
  for (let i = 0; i < tok.length; i++) {
    const x = tok[i], next = tok[i + 1] || '';
    const sm = x.match(/^(\d{2,3})(gb|g|گیگ)?$/);
    if (sm && STORAGE.has(sm[1]) && (sm[2] || /^(gb|گیگ|گیگابایت)/.test(next) || num || +sm[1] >= 64)) { storage ||= sm[1]; continue; }
    if (/^1(tb|ترا)/.test(x) || (x === '1' && /^(tb|ترا)/.test(next))) { storage ||= '1TB'; continue; }
    if (!num && /^[a-z]{0,2}\d{1,3}[a-z]?$/.test(x) && !/^[45]g$/.test(x) && !STORAGE.has(x)) {
      const d = +x.replace(/\D/g, '');
      if (/^[a-z]/.test(x) || d >= 5) num = x.toUpperCase();
    }
  }
  const v = /PROMAX/.test(t) ? 'Pro Max' : /\bPRO\b/.test(t) ? 'Pro' : /MINI/.test(t) ? 'mini' : /PLUS/.test(t) ? 'Plus'
    : /ULTRA/.test(t) ? 'Ultra' : /\bFE\b/.test(t) ? 'FE' : /LITE/.test(t) ? 'Lite' : '';
  return { model: num ? `${num}${v ? ' ' + v : ''}` : '؟', storage: storage || '؟' };
}

// ---------- تاریخ شمسی ----------
const MONTHS = ['فروردین', 'اردیبهشت', 'خرداد', 'تیر', 'مرداد', 'شهریور', 'مهر', 'آبان', 'آذر', 'دی', 'بهمن', 'اسفند'];
const jIndex = (y, m, d) => Math.round(y * 365.2422) + (m <= 6 ? (m - 1) * 31 : 186 + (m - 7) * 30) + d;
const todayJ = (() => {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-u-ca-persian-nu-latn', { year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    return jIndex(parseInt(p.year), parseInt(p.month), parseInt(p.day));
  } catch { return null; }
})();
// جدیدترین تاریخ (انتشار / نردبان / به‌روزرسانی) → چند روز پیش
function daysFromMeta(text) {
  if (todayJ === null || !text) return null;
  let best = null;
  const re = new RegExp(`(\\d{1,2})\\s*(${MONTHS.join('|')})\\s*(\\d{4})`, 'g');
  let m; const t = faToEn(text);
  while ((m = re.exec(t))) { const idx = jIndex(+m[3], MONTHS.indexOf(m[2]) + 1, +m[1]); if (best === null || idx > best) best = idx; }
  return best === null ? null : Math.max(0, todayJ - best);
}

// ---------- سلامت باتری و رجیستری از توضیحات ----------
function parseBattery(desc) {
  const t = norm(desc);
  if (!t) return null;
  const pats = [
    /(?:سلامت\s*باتری|سلامتی\s*باتری|باطری|باتری|بتری|هلث|health|battery|bh)\s*(?:ش|\:|=|-|سلامت|سالم|درصد|٪|%|روی|در|حدود|هست|است|\s)*\s*(\d{2,3})/,
    /(\d{2,3})\s*(?:%|٪|درصد)?\s*(?:سلامت\s*باتری|باتری|باطری|هلث|health|battery)/,
  ];
  for (const re of pats) {
    const m = t.match(re);
    if (m) { const v = +m[1]; if (v >= 50 && v <= 100) return v; }
  }
  if (/باتری\s*(عوض|تعویض)|(تعویض|عوض)\s*باتری/.test(t)) return 'تعویض';
  return null;
}
function parseRegister(desc, title) {
  const t = norm(desc + ' ' + title);
  if (!/(رجیستر|ریجستر|رجستر|register)/.test(t)) return null;
  if (/(رجیستر|ریجستر|رجستر|register)(ی)?\s*(نشده|نیست|ندارد|نداره|نیس|نمیشه)|(بدون|نات|not|غیر)\s*(رجیستر|ریجستر|رجستر|register)|قابل\s*(رجیستر|ریجستر)/.test(t)) return 'ندارد';
  return 'دارد';
}

// ---------- تشخیص رنگ از متن (وقتی دیوار «سایر» زده یا رنگ رو نداره) ----------
const COLORS = [
  ['نارنجی', /(نارنجی|اورنج|orange|کاسمیک)/],
  ['سرمه‌ای', /(سرمه|دیپ\s*بلو|deep\s*blue|navy|نیوی)/],
  ['آبی', /(آبی|ابی|blue|بلو|آسمانی)/],
  ['مشکی', /(مشکی|سیاه|black|بلک|گرافیت|graphite|میدنایت|midnight)/],
  ['سفید', /(سفید|white|وایت|استارلایت|starlight)/],
  ['نقره‌ای', /(نقره|سیلور|silver)/],
  ['طلایی', /(طلایی|گلد|gold)/],
  ['بنفش', /(بنفش|purple|پرپل|یاسی|lavender|لاوندر|مرزنگوشی)/],
  ['سبز', /(سبز|green|گرین|میت|sage|سیج)/],
  ['قرمز', /(قرمز|red\b|رد\s*پروداکت|product\s*red)/],
  ['صورتی', /(صورتی|pink|پینک)/],
  ['زرد', /(زرد|yellow)/],
  ['تیتانیوم طبیعی', /(نچرال|natural|تیتانیوم\s*طبیعی|طبیعی)/],
  ['خاکستری', /(خاکستری|طوسی|gray|grey|گری|اسپیس\s*گری)/],
];
const normColor = (c) => { if (!c) return null; const t = norm(c); const hit = COLORS.find(([, re]) => re.test(t)); return hit ? hit[0] : (/سایر|other/.test(t) ? null : c.trim()); };
function colorFromText(title, desc) {
  for (const src of [title, desc]) {
    const t = norm(src || '');
    // اولویت با جمله‌هایی که کلمه «رنگ» دارن، بعد کل متن
    const near = (t.match(/رنگ\s*[:：]?\s*[^\s،,.]+(\s+[^\s،,.]+)?/) || [])[0];
    for (const part of [near, src === title ? t : null]) {
      if (!part) continue;
      const hit = COLORS.find(([, re]) => re.test(part));
      if (hit) return hit[0];
    }
  }
  return null;
}

// ---------- علامت‌های هشدار و فروشنده عجول ----------
const FLAGS = [
  ['آیکلود/قفل', /(آیکلود|ای کلود|icloud|قفل\s*(اپل|آیدی|ای دی)|اپل\s*آیدی\s*(دارد|قفل)|بای\s*پس|bypass)/],
  ['فیس‌آیدی خراب', /(فیس\s*(آیدی|ایدی|ای دی)|face\s*id)\s*(ندارد|نداره|خراب|کار\s*نمی|غیر\s*فعال|از\s*کار)/],
  ['ترو تون ندارد', /(ترو\s*تون|true\s*tone)\s*(ندارد|نداره|غیرفعال|خاموش)/],
  ['صفحه تعویضی', /((صفحه|ال\s*سی\s*دی|lcd|ال‌سی‌دی|تاچ|ادیسپلی|دیسپلی)\s*(عوض|تعویض|غیر\s*اصل|کپی|های\s*کپی))|((تعویض|عوض)\s*(صفحه|ال\s*سی\s*دی|lcd|تاچ))/],
  ['قطعه تعویضی', /((دوربین|درب\s*پشت|قاب\s*پشت|برد|اسپیکر)\s*(عوض|تعویض))|((تعویض|عوض)\s*(دوربین|درب|برد))|پیغام\s*قطعه|unknown\s*part/],
  ['ترک/ضربه', /(ترک|شکستگی|شکسته|ضربه\s*(خورده|دیده)|خم\s*شده|crack)/],
  ['تعمیری', /(تعمیر\s*شده|باز\s*شده|دست\s*خورده|تعمیری)/],
  ['بدون رجیستر', /(بدون|نات|not|غیر)\s*(رجیستر|ریجستر|رجستر|register)|(رجیستر|ریجستر)\s*(نشده|ندارد|نیست)/],
];
function parseSignals(text) {
  const t = norm(text);
  return {
    flags: FLAGS.filter(([, re]) => re.test(t)).map(([n]) => n),
    urgent: /(فوری|فورى|نیاز\s*مالی|زیر\s*قیمت|مسافرت|مهاجرت|ضرر|زیر\s*بازار|ارزان\s*تر\s*از\s*بازار)/.test(t),
    nego: /(مقطوع)/.test(t) ? 'مقطوع' : /(قابل\s*مذاکره|توافقی|تخفیف|چونه|چانه|جای\s*صحبت)/.test(t) ? 'قابل مذاکره' : null,
  };
}

// نشونه‌های اینکه آگهی «شخصی» در واقع مال فروشگاه/همکاره
const SHOPISH = /(گارانتی\s*(فروشگاه|معتبر|\d)|ضمانت\s*(تعویض|بازگشت|سلامت)|ارسال\s*(به\s*)?(سراسر|تمام|کل)|آدرس\s*(مغازه|فروشگاه)|مغازه|پاساژ|همکار|عمده|خرید\s*و\s*فروش\s*(انواع|گوشی|موبایل)|تعمیرات|لوازم\s*جانبی|بدون\s*ضامن|اقساط\s*(بدون|با\s*چک)|موجودی\s*(متنوع|داریم)|انواع\s*(گوشی|آیفون|ایفون))/;


module.exports = { faToEn, norm, sleep, fmt, fmtM, mean, median, quantile, esc, detectFromTitle, MONTHS, jIndex, daysFromMeta, parseBattery, parseRegister, COLORS, normColor, colorFromText, FLAGS, parseSignals, SHOPISH };
