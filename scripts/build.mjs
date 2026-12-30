// Сводит Meta + Kommo в один набор данных, сжимает и шифрует паролем (AES-256-GCM),
// собирает папку dist/ для публикации на GitHub Pages.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ROOT, loadConfig, readJson, requireEnv, addDays } from './lib.mjs';
import { analyze, previousInsights } from './ai.mjs';

requireEnv('DASHBOARD_PASSWORD');
const cfg = await loadConfig();
const meta = await readJson('meta.json');
if (!meta) throw new Error('Нет .data/meta.json — сначала запустите fetch-meta.mjs');
const kommo = await readJson('kommo.json', { enabled: false });

// --- Разбор названия кампании: «003 | TEST 3 | NAD+ | MESSAGE | INSTAGRAM AND FB | ABO | ALL DEVICES | $21/DAY | 02.12.26»
const N = cfg.naming;
const ign = N.ignore.map((p) => new RegExp(p, 'i'));
const reP = new RegExp(N.platform, 'i'), reB = new RegExp(N.budgetType, 'i'), reD = new RegExp(N.device, 'i');
const reA = N.audience ? new RegExp(N.audience, 'i') : null;
const goals = N.goals.map((g) => ({ ...g, re: new RegExp(g.pattern, 'i') }));
function parseName(name, objective) {
  const out = { svc: null, goal: null, plat: null, bud: null, dev: null, aud: null };
  const svc = [];
  const parts = String(name).split(N.separator).map((x) => x.trim()).filter(Boolean);
  if (parts.length > 1) {
    for (const t of parts) {
      if (ign.some((r) => r.test(t))) continue;
      const g = goals.find((g) => g.re.test(t));
      if (g) { if (!out.goal) out.goal = g.key; continue; } // повторная цель (MESSAGE | WHATSAPP) — не услуга
      if (reA && reA.test(t)) { out.aud = t.toUpperCase(); continue; }
      if (reB.test(t)) { out.bud = t.toUpperCase(); continue; }
      if (reP.test(t)) { out.plat = t.toUpperCase(); continue; }
      if (reD.test(t)) { out.dev = t.toUpperCase(); continue; }
      svc.push(t);
    }
  }
  out.svc = svc.length ? svc.join(' · ') : N.noService;
  if (!out.goal) out.goal = N.objectiveFallback[objective] || 'OTHER';
  return out;
}
// синонимы услуг: «IV_NAD», «IV NAD», «NAD» → «NAD+» (config.naming.serviceAliases)
const aliasKey = (x) => String(x || '').toUpperCase().replace(/Ё/g, 'Е').replace(/[^A-ZА-Я0-9+]+/g, '');
const ALIAS = new Map(Object.entries(N.serviceAliases || {}).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [aliasKey(k), v]));
const canon = (x) => x == null ? x : String(x).split(' · ').map((p) => ALIAS.get(aliasKey(p)) || p).join(' · ');
for (const l of kommo.leads || []) { if (l.svc) l.svc = canon(l.svc); if (l.greeting?.service) l.greeting.service = canon(l.greeting.service); }
for (const c of Object.values(meta.campaigns)) Object.assign(c, parseName(c.n, c.o));
// «PROMOTION BTX» → услуга BTX (акция по конкретной услуге)
for (const c of Object.values(meta.campaigns)) c.svc = String(c.svc).split(' · ').map((x) => x.replace(/^(PROMOTIONS?|PROMOS?|PROMOCION(ES)?|АКЦИЯ|АКЦИИ)\s+(?=\S)/i, '').trim()).join(' · ');

// --- Услуга по креативу и группе объявлений: креатив → группа → кампания.
// Кампании-«контейнеры» (PROMOTION, PROMO, АКЦИИ…): услуга берётся из названия креатива («BTX», «PRP | ES | VIDEO», «NAD+ reels 2»),
// если там нет — из названия группы. В остальных кампаниях креатив/группа переопределяют услугу, только если в названии есть известная услуга.
const CONTAINER = new RegExp(N.containerServices || '^(PROMOTIONS?|PROMOS?|PROMOCION(ES)?|АКЦИИ|АКЦИЯ|OFFERS?|MIX)$', 'i');
const NOT_SVC = new RegExp(N.notServiceTokens || '^(EN|ENG|ENGLISH|ES|ESP|SPA|RU|RUS|CA|CAT|VIDEO|VID|STATIC|STATICA|IMG|IMAGE|PHOTO|FOTO|REELS?|STORIES|STORY|CAROUSEL|КАРУСЕЛЬ|UGC|ВИДЕО|СТАТИКА|ФОТО|COPY|КОПИЯ|V\d+|#?\d+|NEW|НОВОЕ|AD|ОБЪЯВЛЕНИЕ|TEST\s*\d*|ТЕСТ\s*\d*|\d{1,2}\.\d{1,2}(\.\d{2,4})?)$', 'i');
const isContainer = (c) => !!c && String(c.svc).split(' · ').some((x) => CONTAINER.test(x.trim()));
const SVC_KNOWN = new Set([
  ...Object.values(meta.campaigns).flatMap((c) => String(c.svc).split(' · ')).filter((x) => x && x !== N.noService && !CONTAINER.test(x)),
  ...(N.services || []),
  ...ALIAS.values(),
]);
const svcKey = (x) => ` ${String(x).toUpperCase().replace(/Ё/g, 'Е').replace(/[^A-ZА-Я0-9+]+/g, ' ').trim()} `;
const known = () => [...SVC_KNOWN].sort((a, b) => b.length - a.length);
function knownIn(name) {
  const br = String(name || '').match(/\[([^\]]{2,60})\]/);
  if (br) return br[1].trim();
  const k = svcKey(name);
  return known().find((x) => k.includes(svcKey(x))) || null;
}
// первая «смысловая» часть названия: «BTX | ES | VIDEO» → BTX, «PRP video 2» → PRP; дефолтные «Новое объявление…» — пропуск
const DEFAULT_NAME = /^(новое|новая|new)\b|объявлени|группа объявлений|ad set|^копия/i;
function firstToken(name) {
  const n = String(name || '').trim();
  if (!n || DEFAULT_NAME.test(n)) return null;
  const parts = n.includes(N.separator) ? n.split(N.separator) : n.split(/[\s_\-–—]+/);
  const t = parts.map((x) => x.trim()).find((x) => x && !NOT_SVC.test(x) && !ign.some((r) => r.test(x)));
  return t ? t.toUpperCase() : null;
}
const ownSvc = (c) => new Set(String(c?.svc || '').split(' · ').map(svcKey));
// Части структурированного названия креатива («NAD+ | ES | VIDEO», «IV DRIPS | MYERS | ES»):
// без языка, формата, цели, площадки, бюджета, номера/даты и без услуги самой кампании
function svcParts(name, camp) {
  const n = String(name || '').trim();
  if (!n || DEFAULT_NAME.test(n) || !n.includes(N.separator)) return [];
  const own = ownSvc(camp);
  return n.split(N.separator).map((x) => x.trim()).filter((x) => x
    && !NOT_SVC.test(x) && !ign.some((r) => r.test(x)) && !goals.some((g) => g.re.test(x))
    && !reP.test(x) && !reB.test(x) && !reD.test(x) && !(reA && reA.test(x))
    && !CONTAINER.test(x) && !own.has(svcKey(x))).map((x) => x.toUpperCase());
}
// известная услуга в названии, кроме услуги самой кампании («IV DRIPS | MYERS» в кампании IV DRIPS → MYERS)
function knownOther(name, camp) {
  const br = String(name || '').match(/\[([^\]]{2,60})\]/);
  if (br) return br[1].trim();
  const k = svcKey(name), own = ownSvc(camp);
  return known().filter((x) => !own.has(svcKey(x))).find((x) => k.includes(svcKey(x))) || null;
}
// 1-й проход: каждая услуга/протокол из названий креативов во ВСЕХ кампаниях становится «известной»
for (const a of Object.values(meta.ads)) {
  const camp = meta.campaigns[a.c], p = svcParts(a.n, camp);
  if (p.length) SVC_KNOWN.add(p[0]);
  else if (isContainer(camp)) { const t = knownIn(a.n) || firstToken(a.n); if (t) SVC_KNOWN.add(t); }
}
// Услуга креатива: известная услуга из его частей → первая смысловая часть → известная услуга в тексте названия
// → (кампании-контейнеры) первое слово → группа → кампания
function adSvc(name, camp) {
  const p = svcParts(name, camp), own = ownSvc(camp);
  return p.find((x) => SVC_KNOWN.has(x) && !own.has(svcKey(x))) || p[0] || knownOther(name, camp)
    || (isContainer(camp) && !DEFAULT_NAME.test(String(name || '')) ? firstToken(name) : null);
}
const svcOf = (name, container) => knownIn(name) || (container ? firstToken(name) : null);
// группы обычно названы по аудитории («ALL - без интересов») — в них услугу берём, только если она известна или в [скобках]
for (const a of Object.values(meta.adsets)) a.svc = knownOther(a.n, meta.campaigns[a.c]) || meta.campaigns[a.c]?.svc || N.noService;
for (const a of Object.values(meta.ads)) {
  const camp = meta.campaigns[a.c];
  a.svc = adSvc(a.n, camp) || meta.adsets[a.as]?.svc || camp?.svc || N.noService;
}
for (const x of [...Object.values(meta.campaigns), ...Object.values(meta.adsets), ...Object.values(meta.ads)]) if (x.svc) x.svc = canon(x.svc);
for (const [cid, c] of Object.entries(meta.campaigns)) {
  const s = [...new Set(Object.values(meta.ads).filter((a) => a.c === cid).map((a) => a.svc))];
  c.svcs = s.length ? s : [c.svc];
}
{
  const split = Object.values(meta.campaigns).filter((c) => c.svcs.length > 1 || c.svcs[0] !== c.svc);
  if (split.length) {
    console.log('🏷️ Услуги из групп объявлений и креативов:');
    for (const c of split) console.log(`  ${c.n.slice(0, 70)} → ${c.svcs.join(', ')}`);
  }
}

// --- Лиды с сайта считаем только в кампаниях с целью SITE (в остальных пиксельные события — не заявки с сайта)
const isSite = (cid) => meta.campaigns[cid]?.goal === 'SITE';
for (const r of meta.rows) if (!isSite(meta.ads[r[1]]?.c)) r[11] = 0;
for (const arr of Object.values(meta.demo || {})) for (const r of arr) if (!isSite(r[1])) r[13] = 0;

// --- Атрибуция сделок Kommo к объявлениям / ад-сетам / кампаниям
const norm = (s) => String(s ?? '').trim().toLowerCase();
const index = new Map(); // значение → { ad?, adset?, campaign? }
const put = (key, val) => { const k = norm(key); if (k && !index.has(k)) index.set(k, val); };
for (const [id, a] of Object.entries(meta.ads)) { put(id, { ad: id }); put(a.n, { ad: id }); }
for (const [id, a] of Object.entries(meta.adsets)) { put(id, { adset: id }); put(a.n, { adset: id }); }
for (const [id, c] of Object.entries(meta.campaigns)) { put(id, { campaign: id }); put(c.n, { campaign: id }); }
// объявления без показов в периоде (из полного списка кабинета): ID → его аудитория или кампания
for (const [id, [as, c]] of Object.entries(meta.adIndex || {})) {
  if (meta.adsets[as]) put(id, { adset: as }); else if (meta.campaigns[c]) put(id, { campaign: c });
}

const kc = cfg.kommo;
const QUAL = new Set([...(kommo.qualified || []), ...(kc.qualifiedStatusIds || [])].map(Number));
// Продажа: по умолчанию — заполнен «Бюджет» и сделка не в отказе (kommo.saleRule = "budget"); иначе — статус «Успешно»
// Продажа (saleRule "stage"): сделка есть или была на этапе «Пришёл в клинику» или правее — по истории этапов.
// Квал: есть или был на этапе «Квалифицированный лид» или правее. Отказ после квала/продажи всё равно засчитывается.
const LOST = new Set([...(kommo.lostStages || []), ...(kc.lostStatusIds || [])].map(Number));
const stageOf = (l) => {
  const isLost = l.lost ?? LOST.has(l.status);
  const sale = kc.saleRule === 'budget' ? l.price > 0 && !isLost
    : kc.saleRule === 'won' ? kc.wonStatusIds.includes(l.status)
    : l.everSale ?? kc.wonStatusIds.includes(l.status);
  if (sale) return 2;
  if (l.everQual ?? (QUAL.has(l.status) && !isLost)) return 1;
  if (isLost) return 3;
  return 0;
};
// Кампания по услуге из названия сделки: кампании этой услуги, которые крутились в день заявки
// «Лиды с формы (Meta)» = реальные заявки из лид-форм (по дате заявки), а не атрибуция статистики Meta,
// чтобы цифра совпадала с тем, что видно в лид-формах. Органические заявки (не с рекламы) не считаются.
{
  const LFm = meta.leadforms;
  if (LFm?.access && LFm.leads?.length) {
    // объявление без статистики в периоде, но с заявками — добавляем по полному списку кабинета
    for (const x of LFm.leads) {
      const ix = (meta.adIndex || {})[x.ad];
      if (!meta.ads[x.ad] && ix && meta.campaigns[ix[1]]) meta.ads[x.ad] = { n: ix[2] || `Объявление ${x.ad}`, as: meta.adsets[ix[0]] ? ix[0] : null, c: ix[1], tpl: [], s: 'ACTIVE', svc: canon(adSvc(ix[2], meta.campaigns[ix[1]]) || meta.adsets[ix[0]]?.svc || meta.campaigns[ix[1]]?.svc) };
      { const c = meta.campaigns[meta.ads[x.ad]?.c]; const sv = meta.ads[x.ad]?.svc; if (c && sv && !c.svcs.includes(sv)) c.svcs.push(sv); }
    }
    const cnt = new Map(), adsWithLf = new Set();
    for (const x of LFm.leads) { if (x.organic || !meta.ads[x.ad]) continue; const k = `${x.ad}|${x.d}`; cnt.set(k, (cnt.get(k) || 0) + 1); adsWithLf.add(x.ad); }
    const before = meta.rows.reduce((t, r) => t + (r[8] || 0), 0);
    const seen = new Set();
    for (const r of meta.rows) {
      const leadAd = adsWithLf.has(r[1]) || meta.campaigns[meta.ads[r[1]]?.c]?.goal === 'LEADS';
      if (!leadAd) continue;
      const k = `${r[1]}|${r[0]}`; r[8] = cnt.get(k) || 0; seen.add(k);
    }
    for (const [k, n] of cnt) if (!seen.has(k)) { const [ad, d] = k.split('|'); if (d >= meta.range.since && d <= meta.range.until) meta.rows.push([d, ad, 0, 0, 0, 0, 0, 0, n, 0, 0, 0]); }
    const after = meta.rows.reduce((t, r) => t + (r[8] || 0), 0);
    const lost = LFm.leads.filter((x) => !x.organic && !meta.ads[x.ad]).length;
    console.log(`📝 Лиды с формы: по статистике Meta ${before} → по заявкам в лид-формах ${after}${lost ? ` (ещё ${lost} — с объявлений без статистики в периоде)` : ''}, органических заявок: ${LFm.leads.filter((x) => x.organic).length}`);
  }
}
const spendByCampDay = new Map(), resByCampDay = new Map();
for (const r of meta.rows) {
  const c = meta.ads[r[1]]?.c; if (!c) continue;
  const k = `${c}|${r[0]}`;
  spendByCampDay.set(k, (spendByCampDay.get(k) || 0) + r[2]);
  const res = resByCampDay.get(k) || { conv: 0, lead: 0 }; res.conv += r[6]; res.lead += r[8]; resByCampDay.set(k, res);
}
function campBySvc(svc, d, ch, lang) {
  const want = ch === 1 ? ['LEADS'] : ch === 2 || ch === 3 ? ['MESSAGE'] : null;
  const hasSvc = (c) => (c.svcs || [c.svc]).some((x) => norm(x) === norm(svc));
  let cands = Object.entries(meta.campaigns).filter(([, c]) => hasSvc(c) && (!want || want.includes(c.goal)));
  if (!cands.length) cands = Object.entries(meta.campaigns).filter(([, c]) => hasSvc(c));
  // язык из названия сделки (ES/ENG/RU) → предпочитаем кампании, где есть аудитория с этим языком
  if (lang) { const withLang = cands.filter(([id]) => adsetByLang(id, lang)); if (withLang.length) cands = withLang; }
  // крутились в день заявки или в предыдущие 2 дня
  const days = [d, addDays(d, -1), addDays(d, -2)];
  const active = cands.filter(([id]) => days.some((x) => spendByCampDay.get(`${id}|${x}`) > 0));
  if (!active.length) return cands.length ? 'inactive' : null; // кампании услуги есть, но в день заявки не крутились
  const pool = active;
  const score = ([id]) => days.reduce((a, x) => { const r = resByCampDay.get(`${id}|${x}`); return a + (r ? (ch === 1 ? r.lead : ch === 2 || ch === 3 ? r.conv : r.lead + r.conv) : 0); }, 0);
  return pool.sort((a, b) => score(b) - score(a))[0][0];
}
const L_ES = ['es', 'esp', 'spa', 'spanish', 'espanol', 'español', 'castellano', 'испанский', 'исп'];
const L_EN = ['en', 'eng', 'english', 'ingles', 'inglés', 'англ', 'английский'];
const L_RU = ['ru', 'rus', 'russian', 'ruso', 'рус', 'русский'];
const LANG = { es: L_ES, esp: L_ES, en: L_EN, eng: L_EN, english: L_EN, ru: L_RU, rus: L_RU };
function adsetByLang(campaign, lang, svc) {
  let sets = Object.entries(meta.adsets).filter(([, a]) => a.c === campaign);
  // в кампании с несколькими услугами/акциями — сначала группы этой услуги
  if (svc) { const bySvc = sets.filter(([, a]) => norm(a.svc) === norm(svc)); if (bySvc.length) sets = bySvc; else if (!lang) return null; }
  if (!lang) return sets.length === 1 && svc ? sets[0][0] : null;
  const keys = LANG[norm(lang)] || [norm(lang)];
  const hit = sets.find(([, a]) => norm(a.n).split(/[^a-zа-я0-9+]+/i).some((w) => keys.includes(w)));
  return hit?.[0] || (svc && sets.length === 1 ? sets[0][0] : null);
}

let attributed = 0;
const leads = [];
// Длинные названия (≥ 8 символов) и ID ищем и как подстроку в текстах примечаний и переписок
const longKeys = [...index.keys()].filter((k) => k.length >= 8).sort((a, b) => b.length - a.length);
const svcCamp = (svc) => Object.entries(meta.campaigns).find(([, c]) => (c.svcs || [c.svc]).some((x) => norm(x) === norm(svc)))?.[0] || null;
// --- Шаблоны переписки из креативов → объявления
const tnorm = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const tplIndex = []; // [нормализованный текст, ad_id]
for (const [id, a] of Object.entries(meta.ads)) for (const t of a.tpl || []) { const n = tnorm(t); if (n.length >= 6) tplIndex.push([n, id, t]); }
function adByTemplate(chat, d, origin) {
  if (!chat?.length || !tplIndex.length) return null;
  const msgs = chat.map(tnorm).filter((x) => x.length >= 4);
  const close = (m, n) => m.includes(n) || (m.length >= 10 && n.includes(m)); // без регистра, пунктуации, эмодзи
  const hits = tplIndex.filter(([n]) => msgs.some((m) => close(m, n)));
  if (!hits.length) return null;
  const text = [...hits].sort((a, b) => b[0].length - a[0].length)[0][2];
  const days = [d, addDays(d, -1), addDays(d, -2)];
  const spendOn = (id, day) => adDaySpend.get(`${id}|${day}`) || 0;
  // 1) Сверка даты: объявление с этим шаблоном должно крутиться В ДЕНЬ заявки (день — по часовому поясу кабинета Meta).
  //    Если статистики Meta за этот день ещё нет совсем (задержка) — допускаем 2 предыдущих дня.
  const campNames = (arr) => [...new Set(arr.map(([, id]) => meta.campaigns[meta.ads[id]?.c]?.n?.split('|').slice(0, 3).join('|').trim()))].join(', ');
  let pool = hits.filter(([, id]) => spendOn(id, d) > 0), lag = '';
  if (!pool.length) {
    if (dayHasData.has(d)) return { hit: null, text, level: `шаблон есть в ${campNames(hits)}, но в день заявки (${d}) эти объявления не крутились — источник не подтверждён, проверьте`, ambiguous: true };
    pool = hits.filter(([, id]) => days.slice(1).some((x) => spendOn(id, x) > 0));
    if (!pool.length) return { hit: null, text, level: `шаблон есть в ${campNames(hits)}, но эти объявления не крутились ${days[2]}–${d}`, ambiguous: true };
    lag = ` (статистики Meta за ${d} ещё нет — по предыдущим дням)`;
  }
  const narrow = (f) => { const p = pool.filter(f); if (p.length) pool = p; };
  // 2) ад-сет ведёт туда, откуда написал клиент (WhatsApp / Instagram Direct / Messenger)
  const dtRe = origin === 'fb' ? /MESSENGER/ : origin === 'wa' ? /WHATSAPP/ : origin === 'ig' ? /INSTAGRAM_DIRECT/ : null;
  if (dtRe) narrow(([, id]) => dtRe.test(meta.adsets[meta.ads[id]?.as]?.dt || ''));
  const ads = [...new Set(pool.map(([, id]) => id))];
  if (ads.length === 1) return { hit: { ad: ads[0] }, text, level: `объявление, крутилось ${d}${lag}` };
  const adsets = [...new Set(ads.map((id) => meta.ads[id].as))];
  if (adsets.length === 1) return { hit: { adset: adsets[0] }, text, level: `аудитория (шаблон в ${ads.length} объявлениях)${lag}` };
  const camps = [...new Set(ads.map((id) => meta.ads[id].c))];
  if (camps.length === 1) return { hit: { campaign: camps[0] }, text, level: `кампания (шаблон в ${adsets.length} аудиториях)${lag}` };
  // 4) шаблон в нескольких кампаниях, крутившихся в этот день → кампания с наибольшим расходом в день заявки
  const byC = new Map(); ads.forEach((id) => byC.set(meta.ads[id].c, (byC.get(meta.ads[id].c) || 0) + spendOn(id, d) + spendOn(id, days[1]) * 0.5));
  const top = [...byC].sort((x, y) => y[1] - x[1]);
  if (top[0][1] > 0) return { hit: { campaign: top[0][0] }, text, level: `кампания с наибольшим расходом в день заявки (шаблон в ${camps.length} кампаниях — проверьте)` };
  return { hit: null, text, level: `шаблон в ${camps.length} кампаниях — кампанию не определить`, ambiguous: true };
}
const dayHasData = new Set(meta.rows.filter((r) => r[2] > 0).map((r) => r[0]));
const adDaySpend = new Map(); for (const r of meta.rows) adDaySpend.set(`${r[1]}|${r[0]}`, (adDaySpend.get(`${r[1]}|${r[0]}`) || 0) + r[2]);
const rowsAdDay = new Set(meta.rows.filter((r) => r[2] > 0).map((r) => `${r[1]}|${r[0]}`));
const adsetDay = new Set(meta.rows.filter((r) => r[2] > 0).map((r) => `${meta.ads[r[1]]?.as}|${r[0]}`));
// Шаблон из config (kommo.adGreetings) → активные в день заявки кампании переписок нужного языка (и услуги, если указана)
function campByGreeting(g, d, origin) {
  const days = [d, addDays(d, -1), addDays(d, -2)];
  const goal = g.goal || null; // цель не важна: шаблоны бывают и в «Вовлечённости», и в «Переписках»
  const keys = g.lang ? (LANG[norm(g.lang)] || [norm(g.lang)]) : null;
  const langOk = (as) => !keys || norm(meta.adsets[as]?.n || '').split(/[^a-zа-яñé0-9+]+/i).some((w) => keys.includes(w));
  const campOk = (c) => c && (!goal || c.goal === goal) && (!g.service || (c.svcs || [c.svc]).some((x) => norm(x) === norm(g.service)));
  // объявления подходящих кампаний: [ad, adset, campaign, переписки по дням]
  const conv = new Map();
  for (const r of meta.rows) {
    const di = days.indexOf(r[0]); if (di < 0) continue;
    const a = meta.ads[r[1]]; if (!a || !campOk(meta.campaigns[a.c])) continue;
    const x = conv.get(r[1]) || { ad: r[1], as: a.as, c: a.c, spend: 0, by: [0, 0, 0] };
    x.spend += r[2]; x.by[di] += r[6]; conv.set(r[1], x);
  }
  let pool = [...conv.values()].filter((x) => x.spend > 0);
  // объявления, у которых Meta отдала ДРУГИЕ шаблоны, — точно не наши
  const gt = tnorm(g.text);
  pool = pool.filter((x) => { const t = meta.ads[x.ad]?.tpl || []; return !t.length || t.some((y) => tnorm(y).includes(gt) || gt.includes(tnorm(y))); });
  // ад-сет должен вести туда, откуда написал клиент: Messenger / WhatsApp / Instagram Direct
  const dtRe = origin === 'fb' ? /MESSENGER/ : origin === 'wa' ? /WHATSAPP/ : origin === 'ig' ? /INSTAGRAM_DIRECT/ : /(MESSENGER|WHATSAPP|INSTAGRAM_DIRECT|MESSAGING)/;
  const byDt = pool.filter((x) => dtRe.test(meta.adsets[x.as]?.dt || ''));
  if (byDt.length) pool = byDt;
  if (!pool.length) return { hit: null, level: `в день заявки не крутилась ни одна кампания${goal ? ` «${goal}»` : ''}${g.service ? ` услуги ${g.service}` : ''}` };
  // если указана цель/услуга нет — берём только кампании, где Meta вообще считает переписки
  if (!goal) { const msgC = new Set(meta.rows.filter((r) => r[6] > 0).map((r) => meta.ads[r[1]]?.c)); const p2 = pool.filter((x) => msgC.has(x.c)); if (p2.length) pool = p2; }
  const withLang = pool.filter((x) => langOk(x.as));
  let note = '';
  if (keys && withLang.length) pool = withLang; else if (keys) note = ` (аудиторий с языком ${g.lang} не найдено в названиях)`;
  const lvl = (arr, src) => {
    const ads = [...new Set(arr.map((x) => x.ad))], sets = [...new Set(arr.map((x) => x.as))], cs = [...new Set(arr.map((x) => x.c))];
    if (ads.length === 1) return { hit: { ad: ads[0] }, level: `объявление${src}${note}` };
    if (sets.length === 1) return { hit: { adset: sets[0] }, level: `аудитория${src}${note}` };
    if (cs.length === 1) return { hit: { campaign: cs[0] }, level: `кампания${src}${note}` };
    return null;
  };
  // 1) Meta засчитала переписку в день заявки (потом — днём раньше, двумя днями раньше)
  for (let i = 0; i < 3; i++) {
    const withConv = pool.filter((x) => x.by[i] > 0);
    if (!withConv.length) continue;
    const r = lvl(withConv, `, по перепискам Meta за ${days[i]}`);
    if (r) return r;
    // несколько кампаний с переписками — берём ту, где их больше всего, если она явно лидирует
    const byC = new Map(); withConv.forEach((x) => byC.set(x.c, (byC.get(x.c) || 0) + x.by[i]));
    const top = [...byC].sort((p, q) => q[1] - p[1]);
    if (top.length > 1 && top[0][1] > top[1][1]) return { hit: { campaign: top[0][0] }, level: `кампания, больше всего переписок Meta за ${days[i]}${note}` };
    break;
  }
  // 2) без переписок в статистике — по тому, что крутилось
  const r = lvl(pool, `, крутилась в день заявки`);
  if (r) return r;
  const cs = [...new Set(pool.map((x) => x.c))];
  return { hit: null, level: `${cs.length} кампаний${goal ? ` «${goal}»` : ''}${g.lang ? ` с языком ${g.lang}` : ''} крутились в эти дни — укажите service у шаблона` };
}

// --- Сверка с лид-формами Meta
const LF = meta.leadforms || { access: null, leads: [] };
const lfById = new Map(LF.leads.map((x) => [String(x.id), x]));
// по телефону/email — самая ранняя заявка человека (повторные заявки того же человека считаются отдельно)
const LFsorted = [...LF.leads].sort((a, b) => (a.d + (a.t || '')).localeCompare(b.d + (b.t || '')));
const lfByPhone = new Map(); LFsorted.forEach((x) => { if (x.phone && !x.organic && !lfByPhone.has(x.phone)) lfByPhone.set(x.phone, x); });
const lfByEmail = new Map(); LFsorted.forEach((x) => { if (x.email && !x.organic && !lfByEmail.has(x.email)) lfByEmail.set(x.email, x); });
// повторные заявки одного человека (тот же телефон/email уже оставлял заявку раньше)
const lfRepeat = new Map(); // повторная заявка → [первая заявка этого человека, по чему совпало]
{
  const seen = new Map();
  for (const x of [...LF.leads].sort((a, b) => (a.d + (a.t || '')).localeCompare(b.d + (b.t || '')))) {
    if (x.organic) continue;
    const prev = (x.phone && seen.get('p' + x.phone)) || (x.email && seen.get('e' + x.email));
    if (prev) { lfRepeat.set(x.id, [prev.id, x.phone && seen.get('p' + x.phone) ? 'телефон' : 'email']); continue; }
    if (x.phone) seen.set('p' + x.phone, x); if (x.email) seen.set('e' + x.email, x);
  }
}
const lfHow = new Map(); // заявка → как нашлась в CRM (Lead ID / телефон / email)
// всё, что есть у сделки для сверки: Lead ID в любом виде («l:123…», «123.0»), телефоны из контакта и из полей (Phone CAPI и т. п.), email из полей
function dealKeys(l) {
  const phones = new Set(l.phones || []);
  for (const [k, v] of Object.entries(l.fields || {})) if (/phone|тел|móvil|movil|celular|capi|whats/i.test(k)) { const d = String(v).replace(/\D/g, ''); if (d.length >= 9) phones.add(d.slice(-9)); }
  const emails = new Set((l.emails || []).map((e) => e.toLowerCase()));
  for (const v of Object.values(l.fields || {})) { const e = String(v ?? '').trim().toLowerCase(); if (/^[^\s@]+@[^\s@]+$/.test(e)) emails.add(e); }
  return { phones, emails };
}
// Сопоставление заявок лид-форм со сделками заранее, в два прохода:
// 1) точный Lead ID (в любом поле/формате); 2) телефон/email — к сделке этого человека с ближайшей датой (дата сделки может отличаться,
//    например клиент уже был в CRM и заявка добавилась к старой сделке)
const lfAssign = new Map(); // id сделки → [заявка, как]
const lfSamePerson = new Map(); // заявка → сделка этого же человека (уже занята другой его заявкой)
if (kommo.enabled && LF.leads.length) {
  const pool = kommo.leads.filter((l) => l.d >= meta.range.since && l.d <= meta.range.until || true);
  const taken = new Set();
  for (const l of pool) {
    const vals = [l.metaLeadId, ...Object.values(l.fields || {}), l.name].map((v) => String(v ?? ''));
    for (const v of vals) { let hit = null; for (const m of v.matchAll(/\d{12,20}/g)) { const x = lfById.get(m[0]); if (x && !taken.has(x.id)) { hit = x; break; } } if (hit) { lfAssign.set(l.id, [hit, 'Lead ID']); taken.add(hit.id); break; } }
  }
  const keys = new Map(pool.map((l) => [l.id, dealKeys(l)]));
  const dd = (a, b) => Math.abs((new Date(a) - new Date(b)) / 864e5);
  for (const x of LFsorted) {
    if (x.organic || taken.has(x.id) || (!x.phone && !x.email)) continue;
    const all = pool.filter((l) => keys.get(l.id).phones.has(x.phone) || (x.email && keys.get(l.id).emails.has(x.email)));
    if (!all.length) continue;
    const byDate = (a, b) => dd(a.d, x.d) - dd(b.d, x.d);
    const free = all.filter((l) => !lfAssign.has(l.id)).sort(byDate);
    if (free.length) { const l = free[0]; lfAssign.set(l.id, [x, keys.get(l.id).phones.has(x.phone) ? 'телефон' : 'email']); taken.add(x.id); }
    // у человека уже есть сделка с другой его заявкой (например, заполнил форму на ES и на EN) — это не потеря, а повторная заявка
    else { lfSamePerson.set(x.id, all.sort(byDate)[0].id); taken.add(x.id); }
  }
}
function lfMatch(l) { return lfAssign.get(l.id) || [null, null]; }
const matchedLf = new Map();
let verified = 0, unverified = 0;
let metaLeads = 0;
if (kommo.enabled) {
  for (const l of kommo.leads) {
    if (l.d < meta.range.since || l.d > meta.range.until) continue;
    const isMeta = typeof l.ch === 'number' ? l.ch <= 4 : l.ch !== 'ig';
    let hit = null, how = null, verify = 0, vwhy = null, chOverride = null;
    // 0) Сверка с лид-формами Meta: по Lead ID или телефону
    // сверяем ВСЕ сделки (не только уже признанные рекламными): если заявка есть в лид-форме Meta — это лид с рекламы
    {
      const [mlf, mhow] = lfMatch(l);
      const byId = mlf && mhow === 'Lead ID' ? mlf : (l.metaLeadId && lfById.get(String(l.metaLeadId)));
      // одна заявка — одна сделка; дата сделки в пределах 3 дней от заявки
      const near = (x) => x && Math.abs((new Date(x.d) - new Date(l.d)) / 864e5) <= 3;
      const lf = mlf && !mlf.organic && !matchedLf.has(mlf.id) ? mlf : null;
      if (lf && [13, 14].includes(l.ch)) { matchedLf.set(lf.id, l.id); lfHow.set(lf.id, mhow); }
      else if (lf) {
        verify = 1; matchedLf.set(lf.id, l.id); lfHow.set(lf.id, mhow);
        vwhy = `✅ заявка есть в лид-форме Meta (${mhow})`;
        hit = meta.ads[lf.ad] ? { ad: lf.ad } : meta.adsets[lf.adset] ? { adset: lf.adset } : meta.campaigns[lf.campaign] ? { campaign: lf.campaign } : null;
        how = 'лид-форма Meta'; chOverride = 1;
      } else if ((byId && byId.organic) || l.leadCheck === 'noad') {
        chOverride = 14; vwhy = '🧪 Lead ID есть в Meta, но без объявления — тестовая/органическая заявка';
      } else if (l.leadCheck === 'notfound') {
        chOverride = 17; vwhy = '⚠️ Lead ID не найден в Meta';
      } else if (LF.access && l.ch === 1 && l.metaLeadId) {
        chOverride = 17; vwhy = '⚠️ в лид-формах Meta нет заявки с таким Lead ID или телефоном';
      } else if (l.leadCheck === 'ok') { verify = 1; vwhy = '✅ Lead ID подтверждён Meta'; }
    }
    // 0а) «Статистика» Kommo: Meta Ads ad ID / ad set ID / campaign ID — точнее шаблона
    if (!hit && ![12, 13, 14].includes(l.ch)) {
      for (const v of [l.statAd, l.statAdset, l.statCampaign]) {
        if (v && index.has(norm(v))) { hit = index.get(norm(v)); how = 'Статистика Kommo (Meta Ads ID)'; verify = 1; vwhy = vwhy || '✅ ID рекламы Meta в «Статистике» Kommo'; break; }
      }
    }
    // 0б) Шаблон переписки из креатива Meta совпал с первым сообщением в чате
    if (!hit && !chOverride && ![12, 13, 14].includes(l.ch)) {
      const t = adByTemplate(l.chat, l.d, l.origin);
      if (t?.ambiguous) {
        // шаблон есть, но дата/кампания не сходятся — не подтверждаем и не привязываем по шаблону
        vwhy = `⚠️ ${t.level}`;
      } else if (t) {
        hit = t.hit; how = `шаблон переписки «${t.text.slice(0, 40)}» → ${t.level}`;
        verify = 1; vwhy = '✅ текст шаблона из креатива Meta';
        if ((l.ch || 0) > 4 && ![11].includes(l.ch)) chOverride = l.origin === 'wa' ? 2 : l.origin === 'ig' ? 3 : 4;
        else if (l.ch <= 4 && l.ch !== 1) chOverride = l.ch;
      }
    }
    // 1) Lead ID → точное объявление из Meta Lead Ads API
    if (!hit) {
      if (l.metaAd && meta.ads[l.metaAd]) { hit = { ad: l.metaAd }; how = 'Lead ID (Meta)'; }
      else if (l.metaAdset && meta.adsets[l.metaAdset]) { hit = { adset: l.metaAdset }; how = 'Lead ID (Meta)'; }
      else if (l.metaCampaign && meta.campaigns[l.metaCampaign]) { hit = { campaign: l.metaCampaign }; how = 'Lead ID (Meta)'; }
    }
    if (!hit) for (const f of kc.attributionFields) {
      const v = l.fields[norm(f)];
      if (v && index.has(norm(v))) { hit = index.get(norm(v)); how = `поле «${f}»`; break; }
    }
    // запасной путь: любое поле сделки или её название совпадает с ID/названием объявления, ад-сета или кампании
    if (!hit) for (const v of [...Object.values(l.fields), l.name]) { if (v && index.has(norm(v))) { hit = index.get(norm(v)); how = 'поле сделки'; break; } }
    // тексты примечаний и переписки: ищем ID или название объявления/кампании внутри текста
    if (!hit && isMeta && l.texts?.length) {
      const t = norm(l.texts.join(' \n '));
      const k = longKeys.find((x) => t.includes(x));
      if (k) { hit = index.get(k); how = 'текст примечания/переписки'; }
    }
    // шаблон приветствия из рекламы → кампания или услуга
    if (!hit && l.greeting?.campaign && index.has(norm(l.greeting.campaign))) { hit = index.get(norm(l.greeting.campaign)); how = 'шаблон переписки'; }
    else if (!hit && l.greeting && l.ch <= 4) {
      const g = campByGreeting(l.greeting, l.d, l.origin);
      hit = g.hit; how = `шаблон «${l.greeting.text.slice(0, 40)}» → ${g.level}`;
      if (!g.hit) { how = null; vwhy = `шаблон переписки Meta, кампания не определена: ${g.level}`; }
    }
    // услуга из названия сделки («NAD+ | META | ES») или шаблона → кампания этой услуги, активная в день заявки; язык → аудитория
    if (!hit && !chOverride && (l.svc || l.greeting?.service) && (typeof l.ch !== 'number' || l.ch <= 4)) {
      const svc = l.svc || l.greeting.service;
      const c = campBySvc(svc, l.d, l.ch, l.lang);
      if (c === 'inactive') { chOverride = 17; vwhy = `⚠️ в день заявки (${l.d}) кампании услуги «${svc}» не крутились`; }
      else if (c) {
        const as = adsetByLang(c, l.lang, svc);
        hit = as ? { adset: as } : { campaign: c };
        how = `услуга «${svc}»${as ? ` + язык ${l.lang}` : ''} из названия сделки`;
      }
    }
    let ch = typeof l.ch === 'number' ? l.ch : (l.ch === 'ig' ? 5 : 1);
    if (chOverride) ch = chOverride;
    let whyMeta = null;
    // в поле сделки стоит кампания/объявление Meta → это лид с рекламы, даже если чат выглядел как органика
    if (hit && !isMeta && [5, 6, 8, 9, 10].includes(ch) && /поле/.test(how)) {
      ch = l.origin === 'wa' ? 2 : l.origin === 'ig' ? 3 : 4; whyMeta = `кампания Meta в ${how}`;
    }
    // сделки, не относящиеся к Meta (Google, сайт, органика, дубли, комментарии), к кампаниям не привязываем
    if (ch > 4) hit = null;
    // реклама «прочее» + кампания с целью «Лид-форма» → это лид-форма
    if (ch === 4 && hit) { const cid = hit.campaign || meta.adsets[hit.adset]?.c || meta.ads[hit.ad]?.c; if (meta.campaigns[cid]?.goal === 'LEADS') ch = 1; }
    let ad = hit?.ad || null;
    let adset = hit?.adset || (ad ? meta.ads[ad].as : null);
    let campaign = hit?.campaign || (adset ? meta.adsets[adset]?.c : null) || (ad ? meta.ads[ad].c : null);
    if (ch <= 4) { metaLeads++; if (hit) attributed++; if (verify) verified++; }
    if (ch === 17) unverified++;
    const baseWhy = whyMeta || l.why || '';
    const why = [vwhy, verify && /признаков рекламы нет/.test(baseWhy) ? baseWhy.replace(/, признаков рекламы нет/, '') : baseWhy, hit && how ? `кампания по: ${how}` : null].filter(Boolean).join(' · ');
    // [дата, ad_id, adset_id, campaign_id, этап(0 новый,1 квал,2 продажа,3 отказ), сумма, id контакта, канал, id сделки, причина, этап в Kommo, сверено с Meta (1/0), id этапа]
    // путь по воронке: «Новые заявки → Обработка заявки (3 дек) → Отказ (5 дек)»
    const path = l.path?.length ? [l.path[0][1] || null, ...l.path.map((m) => `${m[2]} (${m[0].slice(8, 10)}.${m[0].slice(5, 7)})`)].filter(Boolean).join(' → ') : '';
    leads.push([l.d, ad, adset, campaign, stageOf(l), l.price, l.contact || null, ch, l.id, why, l.statusName || '', verify, l.status, path + (l.qualWhy ? ` · ✓ квал: ${l.qualWhy}` : ''), (l.everBooked || stageOf(l) === 2) ? 1 : 0,
      null, ['wa', 'ig', 'fb', 'tg'].includes(l.origin) ? 1 : 0, l.lang ? String(l.lang).toLowerCase() : null]); // [17] язык из названия сделки // [15] исходная сделка дубля, [16] пришла чатом
  }
  { // диагностика шаблонов без текстов клиентов (логи Actions могут быть публичными)
    const inRange = kommo.leads.filter((l) => l.d >= meta.range.since && l.d <= meta.range.until);
    const chats = inRange.filter((l) => ['wa', 'ig', 'fb'].includes(l.origin));
    const withText = chats.filter((l) => l.chat?.length);
    const byTpl = leads.filter((x) => /кампания по: шаблон/.test(x[9])).length;
    console.log(`💬 Сверка шаблонов: шаблонов из кабинета ${new Set(tplIndex.map((x) => x[0])).size}, из config ${(kc.classify?.adGreetings || []).length}; чатов WA/IG/FB ${chats.length}, из них с прочитанным текстом ${withText.length}; опознано по шаблону ${byTpl}`);
    if (chats.length && !withText.length) console.log('  ⚠️ Тексты чатов Kommo не прочитаны — сверка по шаблонам невозможна (нужен доступ «External chat history» у интеграции)');
    const fresh = chats.filter((l) => l.d >= addDays(meta.range.until, -2));
    fresh.forEach((l) => { const x = leads.find((y) => y[8] === l.id); console.log(`  сделка ${l.id} (${l.d}, ${l.origin}): текст ${l.chat?.length ? "есть" : "НЕ прочитан"} → ${x?.[9]?.slice(0, 200) || "—"} → ${x?.[3] ? meta.campaigns[x[3]]?.n : "кампания не определена"}${x?.[2] ? " / " + meta.adsets[x[2]]?.n : ""}`); });
  }
  console.log(`🔗 Kommo: сделок с рекламы Meta ${metaLeads} (подтверждено Meta: ${verified}), привязано к кампании ${attributed}; не подтверждено: ${unverified}; всего ${leads.length}`);
  const missing = LF.leads.filter((x) => !x.organic && !matchedLf.has(x.id) && !lfSamePerson.has(x.id) && !lfRepeat.has(x.id)).length;
  const withPh = kommo.leads.filter((l) => l.phones?.length).length;
  if (LF.access) console.log(`📝 Заявок из лид-форм Meta нет в CRM: ${missing} · повторные заявки того же человека: ${new Set([...lfSamePerson.keys(), ...lfRepeat.keys()]).size} · сделок Kommo с телефоном: ${withPh} из ${kommo.leads.length}`);
  // диагностика: почему заявка не нашлась (без телефонов в логе — только последние 4 цифры)
  if (LF.access) {
    const all = kommo.leads.map((l) => ({ l, k: dealKeys(l) }));
    for (const x of LF.leads.filter((x) => !x.organic && !matchedLf.has(x.id) && !lfSamePerson.has(x.id) && !lfRepeat.has(x.id)).slice(0, 15)) {
      const byPh = x.phone ? all.filter(({ k }) => k.phones.has(x.phone)) : [];
      const by4 = x.phone ? all.filter(({ k }) => [...k.phones].some((p) => p.endsWith(x.phone.slice(-4)))) : [];
      const byId = all.filter(({ l }) => [l.metaLeadId, ...Object.values(l.fields || {})].some((v) => String(v ?? '').includes(x.id)));
      console.log(`   ··${x.phone?.slice(-4) || '—'} (${x.d}, Lead ID …${x.id.slice(-5)}): сделок с этим телефоном ${byPh.length}, с теми же 4 последними цифрами ${by4.length}${by4.length ? ` (#${by4.slice(0, 3).map(({ l }) => l.id).join(', #')})` : ''}, с этим Lead ID ${byId.length}`);
    }
  }
}

// Заявка лид-формы не нашлась в CRM: ищем сделки-кандидаты без Lead ID (лид-форма по названию «услуга | META | язык»,
// та же дата ±1 день, тот же язык/услуга, ещё не сопоставленные) — чтобы было понятно, «потерялась» заявка или просто без Lead ID
const usedLeads = new Set(matchedLf.values());
function lfCandidates(x) {
  const ad = meta.ads[x.ad], as = meta.adsets[x.adset || ad?.as];
  const svc = norm(ad?.svc || as?.svc || ''), langs = norm(as?.n || '').split(/[^a-zа-я0-9+]+/i);
  const days = [x.d, addDays(x.d, -1), addDays(x.d, 1)];
  return kommo.leads.filter((l) => !usedLeads.has(l.id) && days.includes(l.d) && (l.nameMeta || l.ch === 1) && !l.metaLeadId
    && (!l.lang || langs.some((w) => (LANG[norm(l.lang)] || [norm(l.lang)]).includes(w)))
    && (!l.svc || !svc || norm(l.svc) === svc || svc.includes(norm(l.svc)) || norm(l.svc).includes(svc)))
    .slice(0, 3).map((l) => l.id);
}

// канал сделки после разбора (для сверки) и повторные заявки одного человека (тот же телефон/email раньше в формах)
const leadCh = new Map(leads.map((x) => [x[8], x[7]]));
// Дубль → какую сделку он дублирует: другая сделка того же контакта / телефона / email, не дубль, самая ранняя
{
  const kById = new Map((kommo.leads || []).map((l) => [l.id, l]));
  const keyOf = new Map(kommo.leads.map((l) => [l.id, dealKeys(l)]));
  const orig = new Map();
  for (const x of leads) {
    if (x[7] !== 13) continue;
    const l = kById.get(x[8]); if (!l) continue;
    const k = keyOf.get(l.id);
    const cands = kommo.leads.filter((o) => o.id !== l.id && leadCh.get(o.id) !== 13 && (
      (l.contact && o.contact === l.contact) || [...k.phones].some((p) => keyOf.get(o.id).phones.has(p)) || [...k.emails].some((e) => keyOf.get(o.id).emails.has(e))));
    if (!cands.length) continue;
    cands.sort((a, b) => (a.d < b.d ? -1 : 1));
    const o = cands[0], how = l.contact && o.contact === l.contact ? 'тот же контакт' : [...k.phones].some((p) => keyOf.get(o.id).phones.has(p)) ? 'тот же телефон' : 'тот же email';
    orig.set(l.id, [o.id, how, o.statusName || '', o.d]);
  }
  for (const x of leads) if (orig.has(x[8])) x[15] = orig.get(x[8]);
  {
  // выручка: продажи (пришли в клинику) и поле «Бюджет»
  const sales = leads.filter((x) => x[4] === 2), meta = sales.filter((x) => [1, 2, 3, 4].includes(x[7]));
  const sum = (arr) => arr.reduce((t, x) => t + (x[5] || 0), 0);
  console.log(`💰 Продажи (пришли в клинику): всего ${sales.length}, выручка ${sum(sales)} · с рекламы Meta ${meta.length}, с бюджетом ${meta.filter((x) => x[5] > 0).length}, выручка ${sum(meta)}`);
  for (const x of sales.slice(0, 25)) console.log(`   #${x[8]} · ${x[0]} · «${x[10]}» · бюджет ${x[5] || 0} · канал ${x[7]}`);
}
console.log(`🔁 Дубли: ${leads.filter((x) => x[7] === 13).length}, у ${orig.size} найдена исходная сделка`);
}
const data = {
  v: 1,
  generatedAt: new Date().toISOString(),
  account: { ...meta.account, tz: meta.account?.timezone || cfg.timezone },
  range: meta.range,
  goals: Object.fromEntries([...N.goals.map((g) => [g.key, { l: g.label, r: g.result }]), ['OTHER', { l: 'Другое', r: 'link' }]]),
  campaigns: meta.campaigns,
  naming: { noService: N.noService, notProducts: N.notProducts || [] },
  adsets: meta.adsets,
  ads: meta.ads,
  rows: meta.rows,
  demo: meta.demo || {},
  follows: !!meta.follows,
  visits: !!meta.visits,
  kommo: { enabled: !!kommo.enabled, domain: kommo.domain || null, leads, newest: kommo.newest || null,
    // этапы воронки: [id, название, воронка, порядок, тип: q — квал, s — продажа, l — отказ]
    stages: (kommo.stages || []).map(([id, n, pid, sort, pn]) => [id, n, pid, sort, (kommo.saleStages || []).includes(id) ? 's' : (kommo.lostStages || []).includes(id) ? 'l' : QUAL.has(id) ? 'q' : '', pn]) },
  // сверка: [дата, ad, adset, campaign, id сделки в CRM или null, Lead ID] — без личных данных
  recon: { access: LF.access, error: LF.error ? String(LF.error).slice(0, 200) : null,
    // [дата, ad, adset, campaign, сделка CRM, Lead ID, время, форма, последние 4 цифры телефона, возможные сделки без Lead ID]
    // …, органическая (1/0), канал найденной сделки (13 — дубль, 14 — тест), повторная заявка того же человека (1/0)
    forms: LF.leads.filter((x) => x.d >= meta.range.since).map((x) => [x.d, x.ad, x.adset, x.campaign || meta.ads[x.ad]?.c || null, matchedLf.get(x.id) || null, x.id,
      x.t || null, (LF.forms || {})[x.form] || null, x.phone ? x.phone.slice(-4) : null, matchedLf.get(x.id) || x.organic ? null : lfCandidates(x),
      x.organic ? 1 : 0, matchedLf.get(x.id) ? (leadCh.get(matchedLf.get(x.id)) ?? null) : null, lfRepeat.has(x.id) || lfSamePerson.has(x.id) ? 1 : 0, lfSamePerson.get(x.id) || null,
      // [14] первая заявка этого человека (Lead ID, дата, по чему совпало), [15] как нашлась в CRM
      lfRepeat.has(x.id) ? [lfRepeat.get(x.id)[0], LF.leads.find((y) => y.id === lfRepeat.get(x.id)[0])?.d || null, lfRepeat.get(x.id)[1]] : null, lfHow.get(x.id) || null]) },
};

// --- Выводы Claude: новые раз в ai.everyHours часов (по умолчанию 24) или при ручном запуске, иначе берём прошлые с сайта
if (cfg.ai?.enabled !== false) {
  const every = cfg.ai?.everyHours ?? 24;
  const manual = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' || process.env.FORCE_AI === '1';
  const prev = await previousInsights(cfg);
  const age = prev?.at ? (Date.now() - new Date(prev.at).getTime()) / 36e5 : Infinity;
  if (prev && !prev.error && !manual && age < every) {
    data.ai = prev; console.log(`🤖 Claude: выводы от ${prev.at} (${age.toFixed(1)} ч назад), новые — через ${(every - age).toFixed(1)} ч или при ручном запуске`);
  } else {
    const ai = await analyze(data, cfg);
    if (ai.skip) { console.log(`🤖 Claude: пропуск — ${ai.skip}`); if (prev) data.ai = prev; }
    else if (ai.error) { console.log(`🤖 Claude: ошибка — ${ai.error}`); data.ai = prev ? { ...prev, stale: ai.error } : { error: ai.error }; }
    else { data.ai = ai; console.log(`🤖 Claude (${ai.model}): «${ai.headline}» · токены: вход ${ai.usage?.input_tokens}, выход ${ai.usage?.output_tokens}`); }
  }
}

// --- Шифрование: gzip → AES-256-GCM, ключ из пароля через PBKDF2-SHA256
const iter = 250000;
const salt = crypto.randomBytes(16);
const iv = crypto.randomBytes(12);
const key = crypto.pbkdf2Sync(process.env.DASHBOARD_PASSWORD, salt, iter, 32, 'sha256');
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const gz = zlib.gzipSync(Buffer.from(JSON.stringify(data)), { level: 9 });
const ct = Buffer.concat([cipher.update(gz), cipher.final(), cipher.getAuthTag()]);

const dist = path.join(ROOT, 'dist');
await fs.rm(dist, { recursive: true, force: true });
await fs.cp(path.join(ROOT, 'site'), dist, { recursive: true });
await fs.writeFile(path.join(dist, 'data.enc.json'), JSON.stringify({
  v: 1, kdf: 'PBKDF2-SHA256', iter,
  salt: salt.toString('base64'), iv: iv.toString('base64'), ct: ct.toString('base64'),
}));
await fs.writeFile(path.join(dist, '.nojekyll'), '');
console.log(`✅ dist/ собран: ${(ct.length / 1024).toFixed(0)} КБ зашифрованных данных`);
