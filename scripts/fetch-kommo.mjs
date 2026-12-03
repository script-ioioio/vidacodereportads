// Выгружает сделки (leads) из Kommo CRM за период дашборда.
// Если секреты Kommo не заданы — шаг пропускается, дашборд работает только на данных Meta.
import { loadConfig, writeJson, readJson, sleep, dateInTz } from './lib.mjs';

const cfg = await loadConfig();
const DOMAIN = (process.env.KOMMO_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const TOKEN = process.env.KOMMO_TOKEN;

if (!DOMAIN || !TOKEN) {
  console.log('ℹ️ KOMMO_DOMAIN / KOMMO_TOKEN не заданы — пропускаю Kommo');
  await writeJson('kommo.json', { enabled: false });
  process.exit(0);
}

const BASE = `https://${DOMAIN}/api/v4`;
const meta = await readJson('meta.json');
const tz = meta?.account?.timezone || cfg.timezone;
const sinceTs = Math.floor(new Date(`${meta.range.since}T00:00:00Z`).getTime() / 1000) - 86400; // запас на часовой пояс

async function get(path, params = {}, attempt = 0) {
  const p = new URLSearchParams(params);
  const res = await fetch(`${BASE}${path}?${p}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  if (res.status === 204) return null;
  if (res.status === 429 && attempt < 5) {
    await sleep(2000 * (attempt + 1));
    return get(path, params, attempt + 1);
  }
  if (!res.ok) throw new Error(`Kommo ${res.status} ${path}: ${(await res.text()).slice(0, 300)}`);
  await sleep(160); // лимит Kommo ~7 запросов/сек
  return res.json();
}

// Воронки и статусы — печатаем в лог, чтобы было из чего заполнить config.json
const pipes = await get('/leads/pipelines');
const statusNames = {};
console.log('📋 Воронки и статусы Kommo (id → название):');
for (const p of pipes?._embedded?.pipelines || []) {
  console.log(`  Воронка ${p.id}: ${p.name}`);
  for (const s of p._embedded?.statuses || []) {
    statusNames[s.id] = s.name;
    console.log(`     статус ${s.id}: ${s.name}`);
  }
}

const leads = [];
const fieldNames = new Set();
for (let page = 1; ; page++) {
  const params = {
    limit: '250',
    with: 'contacts',
    page: String(page),
    'filter[created_at][from]': String(sinceTs),
  };
  cfg.kommo.pipelineIds.forEach((id, i) => { params[`filter[pipeline_id][${i}]`] = String(id); });
  const b = await get('/leads', params);
  const batch = b?._embedded?.leads || [];
  for (const l of batch) {
    const fields = {};
    for (const f of l.custom_fields_values || []) {
      const val = f.values?.[0]?.value;
      if (val == null || val === '') continue;
      fieldNames.add(`${f.field_id}: ${f.field_name}${f.field_code ? ` (${f.field_code})` : ''}`);
      fields[String(f.field_name).toLowerCase()] = String(val);
      if (f.field_code) fields[String(f.field_code).toLowerCase()] = String(val);
      fields[String(f.field_id)] = String(val);
    }
    leads.push({
      id: l.id,
      d: dateInTz(l.created_at * 1000, tz),
      status: l.status_id,
      pipeline: l.pipeline_id,
      price: Number(l.price || 0),
      contact: l._embedded?.contacts?.find((c) => c.is_main)?.id || l._embedded?.contacts?.[0]?.id || null,
      fields,
    });
  }
  if (!b?._links?.next || batch.length === 0) break;
}

console.log('🏷️ Заполненные поля сделок (id: название (код)):');
[...fieldNames].sort().forEach((f) => console.log(`  ${f}`));

await writeJson('kommo.json', { enabled: true, statusNames, leads });
console.log(`✅ Kommo: ${leads.length} сделок`);
