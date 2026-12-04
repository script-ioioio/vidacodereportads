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
async function pages(path, params, key, maxPages = 400) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const b = await get(path, { ...params, limit: '250', page: String(page) });
    const batch = b?._embedded?.[key] || [];
    out.push(...batch);
    if (!b?._links?.next || !batch.length) break;
  }
  return out;
}

const lc = (x) => String(x ?? '').toLowerCase();
const has = (text, words) => { const t = lc(text); return (words || []).find((w) => w && t.includes(lc(w))) || null; };

// ---------- 1. Воронки и статусы
const pipes = await get('/leads/pipelines');
const statusNames = {};
console.log('📋 Воронки и статусы Kommo (id → название):');
for (const p of pipes?._embedded?.pipelines || []) {
  console.log(`  Воронка ${p.id}: ${p.name}`);
  for (const s of p._embedded?.statuses || []) { statusNames[s.id] = s.name; console.log(`     статус ${s.id}: ${s.name}`); }
}

// ---------- 2. Все сделки за период
const leadParams = { with: 'contacts,source', 'filter[created_at][from]': String(sinceTs) };
(K.pipelineIds || []).forEach((id, i) => { leadParams[`filter[pipeline_id][${i}]`] = String(id); });
const rawLeads = await pages('/leads', leadParams, 'leads');
console.log(`📦 Сделок за период: ${rawLeads.length}`);
const leadIds = new Set(rawLeads.map((l) => l.id));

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
if (C.readMessages !== false && talksBy.size) {
  const minTs = Math.floor(Date.now() / 1000) - (C.messagesDays || 120) * 86400;
  let read = 0, denied = false;
  for (const [lid, talks] of talksBy) {
    if (denied) break;
    const first = [...talks].sort((a, b) => a.created_at - b.created_at)[0];
    if (!first?.id || first.created_at < minTs) continue;
    try {
      const b = await get(`/talks/${first.id}/messages`, { limit: String(C.messagesPerTalk || 20) });
      const msgs = (b?._embedded?.messages || [])
        .filter((m) => m.author?.type === 'external' || m.type === 'incoming')
        .sort((a, b2) => (a.created_at || 0) - (b2.created_at || 0))
        .slice(0, 3).map((m) => m.text).filter(Boolean);
      if (msgs.length) msgsBy.set(lid, msgs);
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
const CH = { meta_form: 1, meta_wa: 2, meta_ig: 3, meta_other: 4, ig: 5, wa: 6, site: 7, other: 8, fb: 9, tg: 10 };
const greetings = (C.adGreetings || []).filter((g) => g?.text);
const originType = (o) => {
  const x = lc(o);
  if (/insta/.test(x)) return 'ig';
  if (/waba|whats|wa_|^wa$/.test(x)) return 'wa';
  if (/facebook|messenger|fb/.test(x)) return 'fb';
  if (/telegram/.test(x)) return 'tg';
  return x ? 'other' : null;
};
const counts = {};
const leads = [];
for (const l of rawLeads) {
  const tags = (l._embedded?.tags || []).map((t) => t.name).filter(Boolean);
  const source = l._embedded?.source?.name || '';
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
  const origin = originType(talks[0]?.origin) || originType(source) || null;
  const allText = [l.name, source, ...Object.values(fields), ...notes, ...msgs].join(' \n ');

  // сигналы «пришло с рекламы Meta» — по порядку надёжности
  let why = null, greeting = null;
  const metaTag = tags.find((t) => (C.metaTags || K.metaTags || ['META']).map(lc).includes(lc(t)));
  if (metaTag) why = `тег ${metaTag}`;
  if (!why && has(source, C.metaSourceKeywords)) why = `источник: ${source}`;
  const utm = fields.utm_source || fields['utm source'];
  if (!why && utm && has(utm, C.metaUtmSources)) why = `utm_source=${utm}`;
  if (!why && msgs.length) {
    greeting = greetings.find((g) => msgs.some((m) => lc(m).includes(lc(g.text))));
    if (greeting) why = `шаблон приветствия: «${greeting.text.slice(0, 40)}»`;
  }
  if (!why) { const w = has(allText, C.metaTextKeywords); if (w) why = `текст: «${w}»`; }

  let ch;
  if (why) {
    const isForm = has(source, C.leadFormSourceKeywords) || has(allText, ['lead ads', 'leadgen', 'лид-форм', 'lead form', 'instant form']);
    ch = isForm ? 'meta_form' : origin === 'wa' ? 'meta_wa' : origin === 'ig' ? 'meta_ig' : 'meta_other';
  } else if (origin === 'ig') { ch = 'ig'; why = 'чат Instagram, признаков рекламы нет'; }
  else if (origin === 'wa') { ch = 'wa'; why = 'чат WhatsApp, признаков рекламы нет'; }
  else if (origin === 'fb') { ch = 'fb'; why = 'чат Facebook Messenger'; }
  else if (origin === 'tg') { ch = 'tg'; why = 'чат Telegram'; }
  else if (has([source, ...tags].join(' '), C.websiteKeywords)) { ch = 'site'; why = `сайт: ${source || tags.join(', ')}`; }
  else { ch = 'other'; why = source ? `источник: ${source}` : 'нет признаков источника'; }
  counts[ch] = (counts[ch] || 0) + 1;

  leads.push({
    id: l.id,
    d: dateInTz(l.created_at * 1000, tz),
    status: l.status_id,
    pipeline: l.pipeline_id,
    price: Number(l.price || 0),
    contact: l._embedded?.contacts?.find((c) => c.is_main)?.id || l._embedded?.contacts?.[0]?.id || null,
    ch: CH[ch], why,
    greeting: greeting ? { campaign: greeting.campaign || null, service: greeting.service || null } : null,
    name: l.name || '',
    fields,
    texts: [...notes, ...msgs], // только для поиска кампании на этапе сборки, в дашборд не уходит
  });
}

console.log('🧭 Источники сделок по итогам разбора:');
const LABEL = { meta_form: 'Meta · лид-форма', meta_wa: 'Meta · реклама → WhatsApp', meta_ig: 'Meta · реклама → Instagram', meta_other: 'Meta · реклама (прочее)', ig: 'Instagram Direct (органика)', wa: 'WhatsApp (органика)', fb: 'Facebook Messenger', tg: 'Telegram', site: 'Сайт', other: 'Другое' };
Object.entries(counts).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => console.log(`  ${LABEL[k]}: ${n}`));

const tagCount = new Map(), srcCount = new Map(), fieldNames = new Set();
for (const l of rawLeads) {
  (l._embedded?.tags || []).forEach((t) => tagCount.set(t.name, (tagCount.get(t.name) || 0) + 1));
  const s = l._embedded?.source?.name || '(без источника)'; srcCount.set(s, (srcCount.get(s) || 0) + 1);
  (l.custom_fields_values || []).forEach((f) => fieldNames.add(`${f.field_id}: ${f.field_name}${f.field_code ? ` (${f.field_code})` : ''}`));
}
console.log('🔖 Теги:'); [...tagCount].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([t, n]) => console.log(`  ${t}: ${n}`));
console.log('📥 Источники Kommo:'); [...srcCount].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([t, n]) => console.log(`  ${t}: ${n}`));
console.log('🏷️ Поля сделок:'); [...fieldNames].sort().forEach((f) => console.log(`  ${f}`));

await writeJson('kommo.json', { enabled: true, domain: DOMAIN, statusNames, leads });
console.log(`✅ Kommo: ${leads.length} сделок разобрано`);
