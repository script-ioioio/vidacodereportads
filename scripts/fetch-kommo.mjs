// Выгружает ВСЕ сделки Kommo за период и сам определяет, откуда пришла каждая:
//   теги, источник сделки, название, поля, примечания (комментарии), канал чата (Instagram/WhatsApp/…)
//   и первые сообщения клиента в переписке.
// Результат — канал сделки + причина решения («тег META», «текст: anuncio», «шаблон приветствия» …).
// Тексты переписок и примечаний в дашборд НЕ попадают: используются только для определения источника.
import { loadConfig, writeJson, readJson, sleep, dateInTz } from './lib.mjs';

const cfg = await loadConfig();
const DOMAIN = (process.env.KOMMO_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const TOKEN = process.env.KOMMO_TOKEN;

if (!DOMAIN || !TOKEN) {
  console.log('ℹ️ KOMMO_DOMAIN / KOMMO_TOKEN не заданы — пропускаю Kommo');
  await writeJson('kommo.json', { enabled: false });
  process.exit(0);
}

const K = cfg.kommo;
const C = K.classify || {};
const BASE = `https://${DOMAIN}/api/v4`;
const meta = await readJson('meta.json');
const tz = meta?.account?.timezone || cfg.timezone;
const sinceTs = Math.floor(new Date(`${meta.range.since}T00:00:00Z`).getTime() / 1000) - 86400;

async function get(path, params = {}, attempt = 0) {
  const p = new URLSearchParams(params);
  const res = await fetch(`${BASE}${path}${p.toString() ? `?${p}` : ''}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (res.status === 204) return null;
  if (res.status === 429 && attempt < 5) { await sleep(2000 * (attempt + 1)); return get(path, params, attempt + 1); }
  if (!res.ok) {
    const err = new Error(`Kommo ${res.status} ${path}: ${(await res.text()).slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  await sleep(160); // лимит Kommo ~7 запросов/сек
  return res.json();
}
async function pages(path, params, key, maxPages = 400, limit = '250') {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const b = await get(path, { ...params, limit, page: String(page) });
    const batch = b?._embedded?.[key] || [];
    out.push(...batch);
    if (!b?._links?.next || !batch.length) break;
  }
  return out;
}

const lc = (x) => String(x ?? '').toLowerCase().replace(/ё/g, 'е');
const has = (text, words) => { const t = lc(text); return (words || []).find((w) => w && t.includes(lc(w))) || null; };

// ---------- 1. Воронки и статусы
const pipes = await get('/leads/pipelines');
const statusNames = {};
// Квал. лиды = этап, в названии которого есть K.qualifiedFromStage (по умолчанию «квал»), и все этапы правее него
const QFROM = lc(K.qualifiedFromStage || 'квал');
const SFROM = lc(K.saleFromStage || 'пришел в клинику');
const qualified = new Set((K.qualifiedStatusIds || []).map(Number));
const saleStages = new Set();
// Записан в клинику = этап с «записан» (K.bookedFromStage) и всё правее (кроме отказов)
const BFROM = lc(K.bookedFromStage || 'записан');
const bookedStages = new Set();
// Этапы-отказы (где бы они ни стояли в воронке): «Appointment canceled – lost», «Отказ», «No show»…
const LOST_RE = new RegExp(K.lostStagePattern || '(lost|cancel|отказ|отмен|no[ -]?show|не приш|закрыт|closed|declin|perdid|cancelad)', 'i');
const lostStages = new Set([143]);
const stageList = []; // [id, название, воронка, порядок]
console.log('📋 Воронки и этапы Kommo (id → название): ✓ = квал. лид, 💰 = продажа, ✗ = отказ');
for (const p of pipes?._embedded?.pipelines || []) {
  const st = [...(p._embedded?.statuses || [])].sort((a, b) => a.sort - b.sort);
  const from = st.find((x) => lc(x.name).includes(QFROM));
  const sfrom = st.find((x) => lc(x.name).includes(SFROM));
  const bfrom = st.find((x) => lc(x.name).includes(BFROM));
  for (const x of st) {
    statusNames[x.id] = x.name;
    stageList.push([x.id, x.name, p.id, x.sort, p.name]);
    if (x.id === 143 || (x.id !== 142 && LOST_RE.test(x.name))) { lostStages.add(x.id); continue; }
    if (from && x.sort >= from.sort) qualified.add(x.id);
    if (sfrom && x.sort >= sfrom.sort) saleStages.add(x.id);
    if (bfrom && x.sort >= bfrom.sort) bookedStages.add(x.id);
  }
  qualified.add(142);
  console.log(`  Воронка ${p.id}: ${p.name} — квал. с «${from?.name || 'не найден'}», продажа с «${sfrom?.name || 'не найден'}»`);
  for (const x of st) console.log(`     ${saleStages.has(x.id) ? '💰' : qualified.has(x.id) ? '✓ ' : lostStages.has(x.id) ? '✗ ' : '  '} ${x.id}: ${x.name}`);
}

// ---------- 2. Все сделки за период
const leadParams = { with: 'contacts,source,loss_reason', 'filter[created_at][from]': String(sinceTs) };
(K.pipelineIds || []).forEach((id, i) => { leadParams[`filter[pipeline_id][${i}]`] = String(id); });
const rawLeads = await pages('/leads', leadParams, 'leads');
// «Неразобранное» (Incoming leads): обычный список сделок Kommo их не отдаёт — запрашиваем отдельно
{
  const seen = new Set(rawLeads.map((l) => l.id));
  let added = 0;
  const unsortedSt = [];
  for (const p of pipes?._embedded?.pipelines || []) {
    if ((K.pipelineIds || []).length && !K.pipelineIds.includes(p.id)) continue;
    for (const x of p._embedded?.statuses || []) if (x.type === 1 || /неразобран|incoming|unsorted/i.test(x.name)) unsortedSt.push([p.id, x.id]);
  }
  // а) сделки на этапе «Неразобранное» через фильтр по статусу
  for (const [pid, sid] of unsortedSt) {
    try {
      const got = await pages('/leads', { with: leadParams.with, 'filter[created_at][from]': String(sinceTs), 'filter[statuses][0][pipeline_id]': String(pid), 'filter[statuses][0][status_id]': String(sid) }, 'leads', 20);
      for (const l of got) if (!seen.has(l.id)) { seen.add(l.id); rawLeads.push(l); added++; }
    } catch (e) { console.log(`  ⚠️ Неразобранное (этап ${sid}): ${e.message.slice(0, 120)}`); }
  }
  // б) заявки из API «Неразобранного» → их сделки по ID
  try {
    const uns = await pages('/leads/unsorted', { 'order[created_at]': 'desc' }, 'unsorted', 10);
    for (const u of uns) {
      if ((u.created_at || 0) < sinceTs) continue;
      for (const ul of u._embedded?.leads || []) {
        if (seen.has(ul.id)) continue;
        seen.add(ul.id);
        let l = null;
        try { l = await get(`/leads/${ul.id}`, { with: leadParams.with }); } catch { /* нет доступа — соберём из заявки */ }
        if (!l) l = { id: ul.id, name: ul.name || u.metadata?.source_name || 'Неразобранное', status_id: unsortedSt.find((x) => x[0] === u.pipeline_id)?.[1] || unsortedSt[0]?.[1], pipeline_id: u.pipeline_id, price: 0, created_at: u.created_at, custom_fields_values: ul.custom_fields_values || [], _embedded: { contacts: u._embedded?.contacts || [], tags: ul._embedded?.tags || [] } };
        rawLeads.push(l); added++;
      }
    }
  } catch (e) { console.log(`  ⚠️ API «Неразобранного»: ${e.message.slice(0, 120)}`); }
  console.log(`📥 Из «Неразобранного» добавлено сделок: ${added}`);
}
console.log(`📦 Сделок за период: ${rawLeads.length}`);
const newest = rawLeads.reduce((a, l) => (l.created_at > (a?.created_at || 0) ? l : a), null);
if (newest) console.log(`🆕 Последняя сделка в Kommo: #${newest.id}, создана ${new Date(newest.created_at * 1000).toLocaleString('ru-RU', { timeZone: cfg.timezone || 'Europe/Madrid' })} (${cfg.timezone || 'Europe/Madrid'})`);
const leadIds = new Set(rawLeads.map((l) => l.id));

// ---------- 2б. История этапов: через какие этапы сделка проходила (для «был или есть в колонке»)
const passed = new Map(); // lead_id → Set(status_id)
const moves = new Map(); // lead_id → [[время, из этапа, в этап]] — путь по воронке
try {
  const ev = await pages('/events', { 'filter[type]': 'lead_status_changed', 'filter[entity]': 'lead', 'filter[created_at][from]': String(sinceTs) }, 'events', 600, '100');
  for (const e of ev) {
    if (!leadIds.has(e.entity_id)) continue;
    const set = passed.get(e.entity_id) || new Set();
    for (const v of [...(e.value_after || []), ...(e.value_before || [])]) if (v?.lead_status?.id) set.add(v.lead_status.id);
    passed.set(e.entity_id, set);
    const from = e.value_before?.[0]?.lead_status?.id ?? null, to = e.value_after?.[0]?.lead_status?.id ?? null;
    moves.set(e.entity_id, [...(moves.get(e.entity_id) || []), [e.created_at, from, to]]);
  }
  console.log(`🕓 Смен этапов за период: ${ev.length}`);
} catch (e) {
  console.log(`🕓 История этапов не прочитана: ${e.message.slice(0, 120)} — квал/продажа по текущему этапу`);
}

// ---------- 3. Примечания (комментарии) к сделкам
const notesBy = new Map();
try {
  const notes = await pages('/leads/notes', {
    'filter[updated_at][from]': String(sinceTs),
    'filter[note_type][0]': 'common', 'filter[note_type][1]': 'service_message', 'filter[note_type][2]': 'extended_service_message',
  }, 'notes');
  for (const n of notes) {
    if (!leadIds.has(n.entity_id)) continue;
    const t = [n.params?.text, n.params?.service].filter(Boolean).join(' ');
    if (t) notesBy.set(n.entity_id, [...(notesBy.get(n.entity_id) || []), t]);
  }
  console.log(`📝 Примечаний к сделкам: ${[...notesBy.values()].reduce((a, x) => a + x.length, 0)}`);
} catch (e) {
  console.log(`📝 Примечания не прочитаны: ${e.message.slice(0, 120)}`);
}

// ---------- 4. Чаты: канал (origin) и первые сообщения клиента
const talksBy = new Map(); // lead_id → [{id, origin, created_at}]
try {
  const talks = await pages('/talks', {}, 'talks', 80);
  for (const t of talks) {
    const lid = t.entity_type === 'lead' ? t.entity_id : t._embedded?.leads?.[0]?.id;
    if (!lid || !leadIds.has(lid)) continue;
    talksBy.set(lid, [...(talksBy.get(lid) || []), { id: t.talk_id ?? t.id, origin: t.origin || '', created_at: t.created_at }]);
  }
  console.log(`💬 Чатов, привязанных к сделкам: ${[...talksBy.values()].reduce((a, x) => a + x.length, 0)}`);
} catch (e) {
  console.log(`💬 Чаты не прочитаны: ${e.message.slice(0, 120)}`);
}

const msgsBy = new Map(); // lead_id → [первые входящие тексты]
const outBy = new Map();  // lead_id → [первые исходящие: приветствие из рекламы]
if (C.readMessages !== false && talksBy.size) {
  const minTs = Math.floor(Date.now() / 1000) - (C.messagesDays || 120) * 86400;
  let read = 0, denied = false;
  for (const [lid, talks] of talksBy) {
    if (denied) break;
    const first = [...talks].sort((a, b) => a.created_at - b.created_at)[0];
    if (!first?.id || first.created_at < minTs) continue;
    try {
      const b = await get(`/talks/${first.id}/messages`, { limit: String(C.messagesPerTalk || 20) });
      const all = (b?._embedded?.messages || []).sort((a, b2) => (a.created_at || 0) - (b2.created_at || 0));
      const msgs = all.filter((m) => m.author?.type === 'external' || m.type === 'incoming').slice(0, 3).map((m) => m.text).filter(Boolean);
      const outs = all.filter((m) => !(m.author?.type === 'external' || m.type === 'incoming')).slice(0, 2).map((m) => m.text).filter(Boolean);
      if (msgs.length) msgsBy.set(lid, msgs);
      if (outs.length) outBy.set(lid, outs);
      read++;
    } catch (e) {
      if (e.status === 403 || e.status === 402) {
        denied = true;
        console.log(`💬 Тексты переписок недоступны (${e.status}): включите у интеграции доступ «External chat history» (нужен тариф Pro/Enterprise). Источник определяется по остальным сигналам.`);
      }
    }
  }
  if (!denied) console.log(`💬 Прочитано переписок: ${read} (первые сообщения клиента, за последние ${C.messagesDays || 120} дн.)`);
}

// ---------- 5. Классификация источника
const CH = { meta_form: 1, meta_wa: 2, meta_ig: 3, meta_other: 4, ig: 5, wa: 6, site: 7, other: 8, fb: 9, tg: 10, google: 11, comment: 12, dup: 13, test: 14, meta_likely: 15, followup: 16 };
const greetings = (C.adGreetings || []).filter((g) => g?.text);
// сравнение текстов без регистра, пунктуации и эмодзи: «Hi! I'd like…» = «hi i d like…»
const tn = (x) => lc(x).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sameText = (msg, tpl) => {
  const m = tn(msg), t = tn(tpl);
  if (!m || !t) return false;
  return m.includes(t) || (m.length >= 10 && t.includes(m));
};
const originType = (o) => {
  const x = lc(o);
  if (/comment|коммент/.test(x)) return 'comment';
  if (/insta/.test(x)) return 'ig';
  if (/waba|whats|wa_|^wa$/.test(x)) return 'wa';
  if (/facebook|messenger|fb/.test(x)) return 'fb';
  if (/telegram/.test(x)) return 'tg';
  return x ? 'other' : null;
};
const talkOrigins = new Map();
for (const ts of talksBy.values()) for (const t of ts) talkOrigins.set(t.origin || '(пусто)', (talkOrigins.get(t.origin || '(пусто)') || 0) + 1);
const counts = {};
const leads = [];
for (const l of rawLeads) {
  const tags = (l._embedded?.tags || []).map((t) => t.name).filter(Boolean);
  const source = l._embedded?.source?.name || '';
  const loss = l._embedded?.loss_reason?.[0]?.name || l._embedded?.loss_reason?.name || '';
  const fields = {};
  for (const f of l.custom_fields_values || []) {
    const val = f.values?.[0]?.value;
    if (val == null || val === '') continue;
    fields[lc(f.field_name)] = String(val);
    if (f.field_code) fields[lc(f.field_code)] = String(val);
    fields[String(f.field_id)] = String(val);
  }
  const notes = notesBy.get(l.id) || [];
  const msgs = msgsBy.get(l.id) || [];
  const talks = talksBy.get(l.id) || [];
  const tagStr = tags.join(' '), fieldStr = Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ');
  let origin = originType(talks[0]?.origin) || originType(source) || null;
  const commentText = has([...notes, ...msgs].join(' '), C.commentKeywords) || (/comment|коммент/i.test(source) ? source : null);
  if (commentText) origin = 'comment';

  const parts = String(l.name || '').split('|').map((x) => x.trim()).filter(Boolean);
  const nameMeta = parts.length > 1 && parts.some((x) => (C.metaTags || ['META']).some((t) => lc(x) === lc(t)));
  let lang = parts.find((x) => /^(es|en|eng|ru|rus|esp|ca|cat|fr|de|it)$/i.test(x)) || null;
  const svcName = nameMeta ? parts.find((x) => !(C.metaTags || ['META']).some((t) => lc(x) === lc(t)) && x !== lang) || null : null;
  // данные отслеживания Meta из вкладки «Статистика» (Meta Ads ad ID / campaign ID / ad set ID / source, ctwa_clid…)
  const trackRe = new RegExp(C.metaTrackingFieldPattern || '(meta ads|facebook ads|^ad[ _]?id$|campaign[ _]?id|ad ?set[ _]?id|creative[ _]?id|ctwa|fbclid|leadgen)', 'i');
  const tracking = Object.entries(fields).filter(([k, v]) => !/^\d+$/.test(k) && trackRe.test(k) && String(v).trim());
  let ch = null, why = null, greeting = null, sure = false;
  // 0) тестовые заявки — исключаем
  const testRe = new RegExp(`(^|[^a-zа-я])(${(C.testKeywords || ['test', 'тест']).join('|')})([^a-zа-я]|$)`, 'i');
  const isTest = testRe.test(l.name || '') || tags.some((t) => testRe.test(t));
  // 0б) дубли — исключаем
  const lossField = (C.lossReasonFields || ['причина отказа', 'lost reason']).map((f) => fields[lc(f)]).filter(Boolean).join(' ');
  const dup = has([loss, lossField, tagStr].join(' '), C.duplicateKeywords);
  if (isTest) { ch = 'test'; why = 'тестовая заявка — не учитывается'; }
  else if (dup) { ch = 'dup'; why = `дубль (${lossField || loss || 'тег'}) — не учитывается`; }
  // 1) комментарий под постом/рекламой — не лид
  else if (origin === 'comment') { ch = 'comment'; why = `комментарий в Instagram${commentText ? ` («${commentText}»)` : ''} — не лид`; }
  else {
    // 2) Google — раньше любых признаков Meta
    const g = has([source, tagStr, fields.utm_source || ''].join(' '), C.googleKeywords) || has(fieldStr, C.googleClickIds);
    if (g) { ch = 'google'; why = `Google: «${g}»`; }
  }
  if (!ch) {
    // 3) 100% признаки Meta: Lead ID, данные «Статистики» (Meta Ads ad ID…), тег META*, название «услуга | META | язык»
    const leadIdVal = (C.leadIdFields || ['lead id']).map((f) => fields[lc(f)]).find((v) => /^\d{8,}$/.test(String(v || '').trim()));
    if (leadIdVal) { why = `Lead ID ${leadIdVal}`; sure = true; }
    if (!why && tracking.length) { why = `Статистика: ${tracking.map(([k, v]) => `${k}=${String(v).slice(0, 24)}`).slice(0, 2).join(', ')}`; sure = true; }
    // тег, содержащий META («META», «META ADS»…), или название вида «NAD+ | META | ES»
    const metaTag = tags.find((t) => (C.metaTags || ['META']).some((m) => new RegExp(`(^|[^a-zа-я])${m}([^a-zа-я]|$)`, 'i').test(t)));
    if (!why && metaTag) { why = `тег ${metaTag}${origin ? '' : ' (без чата — поставлен вручную)'}`; sure = true; }
    if (!why && nameMeta) { why = `название: ${l.name}`; sure = true; }
    if (!why && has(source, C.metaSourceKeywords)) { why = `источник: ${source}`; sure = true; }
    const utm = fields.utm_source || fields['utm source'];
    if (!why && utm && has(utm, C.metaUtmSources)) { why = `utm_source=${utm}`; sure = true; }
    if (!why && msgs.length) {
      greeting = greetings.find((gr) => msgs.some((m) => sameText(m, gr.text)));
      if (greeting) { why = `шаблон переписки: «${greeting.text.slice(0, 40)}»`; sure = true; if (!lang && greeting.lang) lang = greeting.lang; }
    }
    if (!why) { const w = has(fieldStr, C.metaClickIds); if (w) { why = `метка клика Meta в поле: «${w}»`; sure = true; } }
    // 4) слабые признаки — только в сообщениях самого клиента
    if (!why) { const w = has(msgs.join(' '), C.metaTextKeywords); if (w) why = `клиент написал: «${w}»`; }
    const formByLeadId = !!leadIdVal;
    if (why && !sure) { ch = 'meta_likely'; why = `${why} — только слова в переписке, нужна проверка`; }
    else if (why) {
      // регламент: «услуга | META | язык» — всегда заявка с лид-формы, даже если клиент потом писал в WhatsApp
      const isForm = nameMeta || formByLeadId || has(source, C.leadFormSourceKeywords);
      ch = isForm ? 'meta_form' : origin === 'wa' ? 'meta_wa' : origin === 'ig' ? 'meta_ig' : 'meta_other';
    } else if (origin === 'ig') { ch = 'ig'; why = 'чат Instagram, признаков рекламы нет'; }
    else if (origin === 'wa') { ch = 'wa'; why = 'чат WhatsApp, признаков рекламы нет'; }
    else if (origin === 'fb') { ch = 'fb'; why = 'чат Facebook Messenger'; }
    else if (origin === 'tg') { ch = 'tg'; why = 'чат Telegram'; }
    else if (has([source, tagStr].join(' '), C.websiteKeywords)) { ch = 'site'; why = `сайт: ${source || tagStr}`; }
    else { ch = 'other'; why = source ? `источник: ${source}` : 'нет признаков источника'; }
  }
  counts[ch] = (counts[ch] || 0) + 1;

  leads.push({
    id: l.id,
    d: dateInTz(l.created_at * 1000, tz),
    status: l.status_id,
    statusName: statusNames[l.status_id] || '',
    // Квал: сейчас на квал-этапе или правее. Если вернули назад (в «Обработку» и т. п.) — не квал.
    // Если после квала ушёл в «Отказ» — остаётся квалом.
    // Отказ считается квалом, только если сделку закрыли прямо с квал-этапа (или правее).
    // Был в квале, вернули в «Обработку», потом отказ → не квал.
    // Квал: сейчас на квал-этапе или правее. Отказ — квал, только если ДО перевода в отказ сделка была
    // на квал-этапе (по истории смен этапов Kommo). Вернули из квала назад и не в отказ — не квал.
    everQual: qualified.has(l.status_id) || (lostStages.has(l.status_id) && (() => {
      const mv = (moves.get(l.id) || []).sort((a, b) => a[0] - b[0]);
      const lostAt = [...mv].reverse().find((m) => lostStages.has(m[2]))?.[0] ?? Infinity;
      return mv.some((m) => m[0] <= lostAt && (qualified.has(m[2]) || qualified.has(m[1])));
    })()),
    path: (moves.get(l.id) || []).sort((a, b) => a[0] - b[0]).map((m) => [dateInTz(m[0] * 1000, tz), statusNames[m[1]] || '', statusNames[m[2]] || '']),
    lost: lostStages.has(l.status_id),
    // был или есть на этапе «Записан в клинику» или правее (по истории; после записи ушёл в отказ — всё равно был записан)
    everBooked: bookedStages.size ? [l.status_id, ...(passed.get(l.id) || [])].some((x) => bookedStages.has(x)) : null,
    everSale: saleStages.size ? [l.status_id, ...(passed.get(l.id) || [])].some((x) => saleStages.has(x)) : null,
    pipeline: l.pipeline_id,
    price: Number(l.price || 0),
    contact: l._embedded?.contacts?.find((c) => c.is_main)?.id || l._embedded?.contacts?.[0]?.id || null,
    contacts: (l._embedded?.contacts || []).map((c) => c.id),
    ch: CH[ch], why, origin,
    greeting: greeting ? { campaign: greeting.campaign || null, service: greeting.service || null, lang: greeting.lang || null, goal: greeting.goal || null, text: greeting.text } : null,
    svc: svcName || greeting?.service || null,
    lang,
    metaLeadId: (C.leadIdFields || ['lead id']).map((f) => fields[lc(f)]).find((v) => /^\d{8,}$/.test(String(v || '').trim())) || null,
    name: l.name || '',
    fields,
    texts: [...notes, ...msgs], // только для поиска кампании на этапе сборки, в дашборд не уходит
    chat: [...msgs, ...(outBy.get(l.id) || [])], // первые сообщения чата — сверка с шаблонами креативов
  });
}

// ---------- 5б. Телефоны контактов — чтобы склеить переписку с заявкой того же человека
const phoneOf = new Map(), emailOf = new Map();
let gotContacts = 0, askedContacts = 0;
try {
  const ids = [...new Set(leads.flatMap((l) => [l.contact, ...(l.contacts || [])]).filter(Boolean))];
  askedContacts = ids.length;
  for (let i = 0; i < ids.length; i += 200) {
    const params = {}; ids.slice(i, i + 200).forEach((id, j) => { params[`filter[id][${j}]`] = String(id); });
    const cs = await pages('/contacts', params, 'contacts', 5);
    gotContacts += cs.length;
    for (const c of cs) {
      const ph = (c.custom_fields_values || []).filter((f) => f.field_code === 'PHONE').flatMap((f) => f.values.map((v) => String(v.value).replace(/\D/g, '').slice(-9))).filter((x) => x.length >= 7);
      if (ph.length) phoneOf.set(c.id, ph);
      const em = (c.custom_fields_values || []).filter((f) => f.field_code === 'EMAIL').flatMap((f) => f.values.map((v) => String(v.value).trim().toLowerCase()));
      if (em.length) emailOf.set(c.id, em);
    }
  }
  console.log(`📞 Контактов: запрошено ${askedContacts}, получено ${gotContacts}, с телефоном ${phoneOf.size}; сделок без контакта: ${leads.filter((l) => !l.contact).length}`);
} catch (e) { console.log(`📞 Телефоны не прочитаны: ${e.message.slice(0, 100)}`); }

// ---------- 5в. Переписка после заявки: тот же контакт/телефон уже оставил заявку с рекламы (±30 дней)
{
  const SURE = new Set([1, 2, 3, 4]);
  const keyOf = (l) => [l.contact ? `c${l.contact}` : null, ...(phoneOf.get(l.contact) || []).map((p) => `p${p}`)].filter(Boolean);
  const firstByKey = new Map();
  for (const l of [...leads].filter((x) => SURE.has(x.ch)).sort((a, b) => (a.d < b.d ? -1 : 1))) for (const k of keyOf(l)) if (!firstByKey.has(k)) firstByKey.set(k, l);
  let n = 0;
  for (const l of leads) {
    if ([11, 12, 13, 14].includes(l.ch)) continue;
    const orig = keyOf(l).map((k) => firstByKey.get(k)).find((o) => o && o.id !== l.id);
    if (!orig) continue;
    const days = Math.abs((new Date(l.d) - new Date(orig.d)) / 864e5);
    if (days > (C.followupDays || 30)) continue;
    if (SURE.has(l.ch) && l.d <= orig.d) continue;
    // этап и бюджет переписки засчитываем исходной заявке
    orig.mergedStatuses = [...(orig.mergedStatuses || []), l.status, ...(passed.get(l.id) || [])];
    orig.price = Math.max(orig.price || 0, l.price || 0);
    orig.everQual = orig.everQual || l.everQual; orig.everSale = orig.everSale || l.everSale; orig.everBooked = orig.everBooked || l.everBooked;
    l.ch = CH.followup; l.why = `тот же клиент, что в сделке #${orig.id} (${orig.why.split(' · ')[0]}) — этап и бюджет засчитаны ей`;
    n++;
  }
  console.log(`🔗 Переписок/повторных сделок после заявки с рекламы: ${n}`);
  for (const l of leads) { l.phones = [...new Set([l.contact, ...(l.contacts || [])].flatMap((c) => phoneOf.get(c) || []))]; l.emails = [...new Set([l.contact, ...(l.contacts || [])].flatMap((c) => emailOf.get(c) || []))]; delete l.contacts; }
}

// ---------- 6. Lead ID → объявление / ад-сет / кампания (Meta Lead Ads API)
const META_TOKEN = process.env.META_ACCESS_TOKEN;
const withLeadId = leads.filter((l) => l.metaLeadId && l.ch <= 4);
if (withLeadId.length && !META_TOKEN) {
  console.log(`🆔 Lead ID есть у ${withLeadId.length} сделок, но токен Meta не передан в шаг Kommo — см. README (workflow)`);
} else if (withLeadId.length) {
  const V = process.env.META_API_VERSION || cfg.meta.apiVersion;
  let ok = 0, denied = null;
  for (const l of withLeadId) {
    try {
      const u = `https://graph.facebook.com/${V}/${l.metaLeadId}?${new URLSearchParams({ fields: 'ad_id,adset_id,campaign_id,form_id,created_time,is_organic', access_token: META_TOKEN })}`;
      const b = await (await fetch(u)).json();
      if (b.error) {
        if (/permission|leads_retrieval|access token/i.test(b.error.message)) { denied = b.error.message; break; }
        if (/does not exist|cannot be loaded|Unsupported get/i.test(b.error.message)) l.leadCheck = 'notfound';
        continue;
      }
      Object.assign(l, { metaAd: b.ad_id || null, metaAdset: b.adset_id || null, metaCampaign: b.campaign_id || null, metaForm: b.form_id || null });
      l.leadCheck = b.ad_id ? 'ok' : 'noad'; // заявка без объявления = тестовая или органическая
      ok++;
      await sleep(60);
    } catch { /* сеть — пропускаем */ }
  }
  if (denied) console.log(`🆔 Lead ID не читаются: ${denied.slice(0, 140)}\n   → перевыпустите токен Meta с правами leads_retrieval, pages_show_list, pages_read_engagement, ads_management и дайте системному пользователю доступ к Странице (см. README). Пока привязка по названию сделки.`);
  else console.log(`🆔 Lead ID → объявление: ${ok} из ${withLeadId.length}`);
}

// ---------- 6б. «Статистика» Kommo: Meta Ads ad ID / ad set ID / campaign ID → точная кампания
{
  const pick = (f, ...keys) => keys.map((k) => f[k]).find((v) => /^\d{6,}$/.test(String(v || '').trim()));
  const withStat = leads.filter((l) => l.ch <= 4 || l.ch === CH.followup);
  let n = 0;
  for (const l of withStat) {
    const f = l.fields || {};
    l.statAd = pick(f, 'meta_ad_id', 'meta ads ad id') || null;
    l.statAdset = pick(f, 'meta_adset_id', 'meta ads ad set id', 'meta ads adset id') || null;
    l.statCampaign = pick(f, 'meta_campaign_id', 'meta ads campaign id') || null;
    if (l.statAd || l.statAdset || l.statCampaign) n++;
  }
  // объявление может отсутствовать в статистике кабинета (нет показов в периоде) — узнаём его кампанию у Meta
  const need = withStat.filter((l) => l.statAd && !l.statCampaign);
  if (need.length && META_TOKEN) {
    const V = process.env.META_API_VERSION || cfg.meta.apiVersion;
    const cache = new Map();
    for (const l of need) {
      if (!cache.has(l.statAd)) {
        try {
          const b = await (await fetch(`https://graph.facebook.com/${V}/${l.statAd}?${new URLSearchParams({ fields: 'adset_id,campaign_id', access_token: META_TOKEN })}`)).json();
          cache.set(l.statAd, b.error ? null : b);
        } catch { cache.set(l.statAd, null); }
      }
      const b = cache.get(l.statAd);
      if (b) { l.statAdset = l.statAdset || b.adset_id || null; l.statCampaign = b.campaign_id || null; }
    }
  }
  console.log(`📊 «Статистика» Kommo (Meta Ads ad/ad set/campaign ID) есть у ${n} сделок`);
}

console.log('🧭 Источники сделок по итогам разбора:');
const LABEL = { meta_likely: 'Возможно реклама (проверить)', followup: 'Переписка после заявки (тот же клиент)', test: 'Тестовые (исключены)', google: 'Google', comment: 'Комментарии Instagram (не лиды)', dup: 'Дубли (исключены)', meta_form: 'Meta · лид-форма', meta_wa: 'Meta · реклама → WhatsApp', meta_ig: 'Meta · реклама → Instagram', meta_other: 'Meta · реклама (прочее)', ig: 'Instagram Direct (органика)', wa: 'WhatsApp (органика)', fb: 'Facebook Messenger', tg: 'Telegram', site: 'Сайт', other: 'Другое' };
Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => console.log(`  ${LABEL[k]}: ${n}`));

const tagCount = new Map(), srcCount = new Map(), fieldNames = new Set();
for (const l of rawLeads) {
  (l._embedded?.tags || []).forEach((t) => tagCount.set(t.name, (tagCount.get(t.name) || 0) + 1));
  const s = l._embedded?.source?.name || '(без источника)'; srcCount.set(s, (srcCount.get(s) || 0) + 1);
  (l.custom_fields_values || []).forEach((f) => fieldNames.add(`${f.field_id}: ${f.field_name}${f.field_code ? ` (${f.field_code})` : ''}`));
}
console.log('💬 Каналы чатов (origin):'); [...talkOrigins].sort((a, b) => b[1] - a[1]).forEach(([t, n]) => console.log(`  ${t}: ${n}`));
console.log('🔖 Теги:'); [...tagCount].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([t, n]) => console.log(`  ${t}: ${n}`));
console.log('📥 Источники Kommo:'); [...srcCount].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([t, n]) => console.log(`  ${t}: ${n}`));
console.log('🏷️ Поля сделок:'); [...fieldNames].sort().forEach((f) => console.log(`  ${f}`));

// Проверка «Записан в клинику»: кто был записан и где сейчас (только сделки с рекламы Meta, за весь период выгрузки)
{
  const META = new Set([1, 2, 3, 4]);
  const b = leads.filter((l) => l.everBooked && META.has(l.ch));
  const where = {}; b.forEach((l) => { const k = saleStages.has(l.status) ? 'пришли в клинику и дальше' : bookedStages.has(l.status) ? `сейчас на «${l.statusName}»` : lostStages.has(l.status) ? `после записи — отказ («${l.statusName}»)` : `вернули назад («${l.statusName}»)`; where[k] = (where[k] || 0) + 1; });
  console.log(`📅 Были записаны в клинику (с рекламы Meta): ${b.length} → ${Object.entries(where).map(([k, v]) => `${k}: ${v}`).join(' · ')}`);
  for (const l of b.filter((l) => !bookedStages.has(l.status) && !saleStages.has(l.status)).slice(0, 20)) {
    const mv = (moves.get(l.id) || []).sort((x, y) => x[0] - y[0]);
    console.log(`   #${l.id} · сейчас «${l.statusName}» · путь: ${mv.map((m) => statusNames[m[2]] || m[2]).join(' → ') || 'истории нет'}`);
  }
}
// Отказы, засчитанные как квал: на каком квал-этапе были до отказа (для проверки)
{
  const lostQ = leads.filter((l) => l.lost && l.everQual && l.ch <= 4);
  console.log(`🔎 Отказы, засчитанные квалом: ${lostQ.length} (квал, только если ДО отказа сделка была на ✓-этапе)`);
  for (const l of lostQ) {
    const mv = (moves.get(l.id) || []).sort((a, b) => a[0] - b[0]);
    const q = mv.find((m) => qualified.has(m[2]));
    l.qualWhy = q ? `был на «${statusNames[q[2]]}» ${dateInTz(q[0] * 1000, tz)}, потом отказ` : 'квал без истории этапов';
    console.log(`  #${l.id} · ${l.qualWhy} · путь: ${mv.map((m) => statusNames[m[2]] || m[2]).join(' → ') || 'истории нет'}`);
  }
}
// Свежие сделки (3 дня): как разобраны — без текстов клиентов и телефонов
{
  const NAME = Object.fromEntries(Object.entries(CH).map(([k, v]) => [v, k]));
  const raw = new Map(rawLeads.map((l) => [l.id, l.created_at]));
  const from = Date.now() / 1000 - 3 * 86400;
  const fresh = [...leads].filter((l) => (raw.get(l.id) || 0) >= from).sort((x, y) => (raw.get(y.id) || 0) - (raw.get(x.id) || 0));
  const cnt = {}; fresh.forEach((l) => { const k = NAME[l.ch] || l.ch; cnt[k] = (cnt[k] || 0) + 1; });
  console.log(`🧾 Сделки за 3 дня: ${fresh.length} · ${Object.entries(cnt).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
  console.log('   номер · создана · этап · чат · текст прочитан · ID из «Статистики» · канал · почему');
  for (const l of fresh) console.log(`  #${l.id} · ${new Date((raw.get(l.id) || 0) * 1000).toLocaleString('ru-RU', { timeZone: cfg.timezone || 'Europe/Madrid', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })} · ${(l.statusName || '').slice(0, 18)} · ${l.origin || '—'} · ${l.chat?.length ? 'да' : 'нет'} · ${l.statAd || l.statCampaign ? 'да' : 'нет'} · ${NAME[l.ch] || l.ch} · ${String(l.why || '').replace(/«[^»]{25,}»/g, '«…»').slice(0, 100)}`);
}
await writeJson('kommo.json', { enabled: true, domain: DOMAIN, statusNames, qualified: [...qualified], saleStages: [...saleStages], lostStages: [...lostStages], stages: stageList, leads, newest: newest ? newest.created_at * 1000 : null, fetchedAt: Date.now() });
console.log(`✅ Kommo: ${leads.length} сделок разобрано`);
