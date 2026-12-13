// Выгружает Meta Ads (Insights API):
//  • статистику по объявлениям с разбивкой по дням;
//  • демографию (пол, возраст, устройство, плейсмент) по кампаниям и дням;
//  • справочники кампаний, ад-сетов (с настройками аудитории) и креативов (превью 600px, тексты).
import { loadConfig, writeJson, sleep, dateInTz, addDays, requireEnv } from './lib.mjs';

requireEnv('META_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID');
const cfg = await loadConfig();
const TOKEN = process.env.META_ACCESS_TOKEN;
const ACC = process.env.META_AD_ACCOUNT_ID.startsWith('act_')
  ? process.env.META_AD_ACCOUNT_ID
  : `act_${process.env.META_AD_ACCOUNT_ID}`;
const BASE = `https://graph.facebook.com/${process.env.META_API_VERSION || cfg.meta.apiVersion}`;

const ALL_STATUSES = [
  'ACTIVE', 'PAUSED', 'DELETED', 'PENDING_REVIEW', 'DISAPPROVED', 'PREAPPROVED',
  'PENDING_BILLING_INFO', 'CAMPAIGN_PAUSED', 'ARCHIVED', 'ADSET_PAUSED', 'IN_PROCESS', 'WITH_ISSUES',
];

const url = (path, params = {}) => `${BASE}/${path}?${new URLSearchParams({ ...params, access_token: TOKEN })}`;

async function graph(u, attempt = 0) {
  let body;
  try {
    body = await (await fetch(u)).json();
  } catch (e) {
    body = { error: { message: String(e), is_transient: true } };
  }
  if (body?.error) {
    const e = body.error;
    const retriable = e.is_transient || [1, 2, 4, 17, 32, 613, 80000, 80004].includes(e.code);
    if (retriable && attempt < 6) {
      const wait = 15000 * 2 ** attempt;
      console.warn(`⏳ Meta API лимит/сбой (${e.code}): ${e.message}. Повтор через ${wait / 1000}с`);
      await sleep(wait);
      return graph(u, attempt + 1);
    }
    throw new Error(`Meta API ошибка ${e.code ?? ''}/${e.error_subcode ?? ''}: ${e.message}`);
  }
  return body;
}

async function paged(u) {
  const out = [];
  for (let next = u; next; ) {
    const b = await graph(next);
    out.push(...(b.data || []));
    next = b.paging?.next;
  }
  return out;
}

// Справочники: сначала списком через рёбра кабинета (/ads, /adsets, /campaigns, /adcreatives),
// затем недостающие объекты (удалённые и т. п.) — по одному. Параметр ?ids= в API v26+ отключён.
const ALL = {}; // все объекты ребра (и без показов) — для сопоставления ID из CRM
async function fromEdge(edge, fields, need, extra = {}) {
  const out = {};
  const want = new Set(need);
  const tryList = async (params) => {
    const list = await paged(url(`${ACC}/${edge}`, { fields: `id,${fields}`, limit: '200', ...params }));
    ALL[edge] = ALL[edge] || {};
    for (const o of list) { ALL[edge][o.id] = o; if (want.has(o.id)) out[o.id] = o; }
  };
  try {
    await tryList(extra);
  } catch (e) {
    const { effective_status, ...rest } = extra;
    try {
      if (!effective_status) throw e;
      await tryList(rest); // в новых версиях API фильтр статусов на рёбрах не принимается
    } catch (e2) {
      console.warn(`⚠️ ${edge}: ${e2.message} — догружаю по одному`);
    }
  }
  const missing = need.filter((id) => !out[id]);
  let denied = 0;
  for (const id of missing.slice(0, 300)) {
    if (denied >= 3) break; // нет прав на этот тип объектов — не тратим запросы
    try {
      const { thumbnail_width, thumbnail_height } = extra;
      const p = { fields };
      if (thumbnail_width) Object.assign(p, { thumbnail_width, thumbnail_height });
      out[id] = await graph(url(id, p));
    } catch (e) {
      if (/\(#10\)|permission/i.test(e.message)) denied++;
      else console.warn(`   ${edge} ${id}: ${e.message}`);
    }
  }
  if (denied >= 3) console.log(`  ${edge}: нет прав у приложения — пропускаю`);
  else if (missing.length) console.log(`  ${edge}: ${need.length - missing.length} списком, ${Math.min(missing.length, 300)} по одному`);
  return out;
}
const STATUS_PARAM = { effective_status: JSON.stringify(ALL_STATUSES) };

// --- метрики из actions
const seenActions = new Set();
const act = (arr, type) => Number(arr?.find((a) => a.action_type === type)?.value || 0);
const firstOf = (arr, types) => { for (const t of types) { const v = act(arr, t); if (v) return v; } return 0; };
// Подписки: сначала типы из config.json, иначе — любые типы действий со словом follow (кроме отписок)
const FOLLOW_RE = /follow/i, UNFOLLOW_RE = /unfollow/i;
const followTypes = new Set();
const follows = (arr) => {
  const v = firstOf(arr, cfg.meta.followActions);
  if (v) { cfg.meta.followActions.forEach((t) => act(arr, t) && followTypes.add(t)); return v; }
  let sum = 0;
  for (const a of arr || []) if (FOLLOW_RE.test(a.action_type) && !UNFOLLOW_RE.test(a.action_type)) { sum += Number(a.value || 0); followTypes.add(a.action_type); }
  return sum;
};
const metrics = (r) => {
  (r.actions || []).forEach((a) => seenActions.add(a.action_type));
  return [
    Math.round(Number(r.spend || 0) * 100) / 100,
    Number(r.impressions || 0),
    Number(r.clicks || 0),
    Number(r.inline_link_clicks || 0),
    act(r.actions, cfg.meta.conversationAction),
    act(r.actions, cfg.meta.replyAction),
    firstOf(r.actions, cfg.meta.leadActions),
    r.instagram_profile_follow != null ? Number(r.instagram_profile_follow) : follows(r.actions),
    Number(r.instagram_profile_visits || 0),
    firstOf(r.actions, cfg.meta.siteLeadActions || ['offsite_conversion.fb_pixel_lead']),
  ];
};
const BASE_FIELDS = 'spend,impressions,clicks,inline_link_clicks,actions';

// --- период
const account = await graph(url(ACC, { fields: 'name,currency,timezone_name' }));
const tz = account.timezone_name || cfg.timezone;
const until = dateInTz(new Date(), tz);
const since = addDays(until, -(cfg.days - 1));
console.log(`📊 ${account.name} (${ACC}), ${account.currency}, ${tz}: ${since} → ${until}`);

async function insights(params) {
  const out = [];
  for (let s = since; s <= until; s = addDays(s, 30)) {
    const e = addDays(s, 29) < until ? addDays(s, 29) : until;
    out.push(...await paged(url(`${ACC}/insights`, {
      time_increment: '1',
      time_range: JSON.stringify({ since: s, until: e }),
      limit: '500',
      use_unified_attribution_setting: 'true',
      filtering: JSON.stringify([{ field: 'ad.effective_status', operator: 'IN', value: ALL_STATUSES }]),
      ...params,
    })));
  }
  return out;
}

// 0. Проверяем, отдаёт ли Meta этому кабинету новые поля Instagram (подписки, посещения профиля)
const EXTRA = [];
for (const f of ['instagram_profile_follow', 'instagram_profile_visits']) {
  try {
    await graph(url(`${ACC}/insights`, { fields: f, date_preset: 'last_30d' }));
    EXTRA.push(f);
  } catch (e) {
    console.log(`  поле ${f} недоступно: ${e.message.slice(0, 120)}`);
  }
}
console.log(`  доп. поля Instagram: ${EXTRA.length ? EXTRA.join(', ') : 'нет'}`);
const FIELDS = ['campaign_id,adset_id,ad_id', BASE_FIELDS, ...EXTRA].join(',');

// 1. Статистика по объявлениям по дням: [дата, ad_id, расход, показы, клики, клики по ссылке, переписки, ответы, лиды, подписчики, посещения профиля IG, лиды с сайта]
const idMap = {};
const rows = [];
for (const r of await insights({ level: 'ad', fields: FIELDS })) {
  idMap[r.ad_id] = { adset: r.adset_id, campaign: r.campaign_id };
  rows.push([r.date_start, r.ad_id, ...metrics(r)]);
}
console.log(`  объявления × дни: ${rows.length} строк`);

// 2. Демография по кампаниям по дням — сразу парами (из пары считаются и одиночные срезы):
//    ag: [дата, campaign_id, возраст, пол, …9 метрик]
//    pd: [дата, campaign_id, плейсмент, устройство, …9 метрик]
const demo = {};
const PAIRS = {
  ag: { breakdowns: 'age,gender', key: (r) => [r.age, r.gender] },
  pd: { breakdowns: 'publisher_platform,platform_position,impression_device', key: (r) => [`${r.publisher_platform} · ${r.platform_position}`, r.impression_device] },
};
for (const [key, p] of Object.entries(PAIRS)) {
  try {
    let data;
    try {
      data = await insights({ level: 'campaign', breakdowns: p.breakdowns, fields: ['campaign_id', BASE_FIELDS, ...EXTRA].join(',') });
    } catch (e) {
      if (!EXTRA.length) throw e;
      console.warn(`  ${p.breakdowns}: без доп. полей Instagram (${e.message.slice(0, 80)})`);
      data = await insights({ level: 'campaign', breakdowns: p.breakdowns, fields: ['campaign_id', BASE_FIELDS].join(',') });
    }
    demo[key] = data.map((r) => [r.date_start, r.campaign_id, ...p.key(r), ...metrics(r)]);
    console.log(`  демография ${p.breakdowns}: ${demo[key].length} строк`);
  } catch (e) {
    console.warn(`⚠️ демография ${p.breakdowns} не выгрузилась: ${e.message}`);
    demo[key] = [];
  }
}

// 3. Справочники
const adIds = Object.keys(idMap);
const adsetIds = [...new Set(Object.values(idMap).map((m) => m.adset))];
const campIds = [...new Set(Object.values(idMap).map((m) => m.campaign))];

const adsRaw = await fromEdge('ads', 'name,effective_status,creative{id},adset_id,campaign_id', adIds, STATUS_PARAM);
// Аудитория на уровне креатива (creative audience pairing): возраст/пол задаются в объявлении, а ад-сет остаётся 18–65
const personas = {};
try {
  const list = await paged(url(`${ACC}/ads`, { fields: 'id,creative_audience_pairing_persona', limit: '200' }));
  for (const a of list) if (a.creative_audience_pairing_persona) personas[a.id] = a.creative_audience_pairing_persona;
  console.log(`  аудитории креативов (persona): ${Object.keys(personas).length}`);
} catch (e) {
  console.log(`  аудитории креативов (persona) недоступны: ${e.message.slice(0, 100)}`);
}
const personaTxt = (p) => {
  if (!p) return null;
  const a = `${p.age_min ?? 18}–${p.age_max ?? 65}${(p.age_max ?? 65) >= 65 ? '+' : ''}`;
  const g = p.genders?.length === 1 ? (p.genders[0] === 1 ? 'Мужчины' : 'Женщины') : null;
  return [a, g].filter(Boolean).join(' · ');
};
const creativeIds = [...new Set(Object.values(adsRaw).map((a) => a.creative?.id).filter(Boolean))];
const crRaw = await fromEdge('adcreatives',
  'object_type,thumbnail_url,image_url,title,body,video_id,call_to_action_type,object_story_spec,asset_feed_spec,instagram_permalink_url,effective_object_story_id',
  creativeIds, { thumbnail_width: '600', thumbnail_height: '600' });
const adsetsRaw = await fromEdge('adsets',
  'name,effective_status,targeting,optimization_goal,destination_type,daily_budget,lifetime_budget', adsetIds, STATUS_PARAM);
// Языки таргетинга: Meta отдаёт только ID локалей → названия через поиск adlocale
const LOCALE = new Map();
{
  const need = new Set(Object.values(adsetsRaw).flatMap((a) => a.targeting?.locales || []).map(Number));
  const tryQ = async (q) => {
    try {
      const b = await graph(url('search', { type: 'adlocale', limit: '1000', ...(q != null ? { q } : {}) }));
      for (const x of b.data || []) LOCALE.set(Number(x.key), x.name);
    } catch { /* пропуск */ }
  };
  if (need.size) {
    await tryQ('');
    for (const q of ['en', 'es', 'ru', 'ca', 'a', 'e', 'i', 'o', 'u', 'r', 'n']) { if ([...need].every((k) => LOCALE.has(k))) break; await tryQ(q); }
    const miss = [...need].filter((k) => !LOCALE.has(k));
    console.log(`🌐 Языки таргетинга: ${[...need].map((k) => LOCALE.get(k) || `#${k}`).join(', ')}${miss.length ? ` (без названия: ${miss.length})` : ''}`);
  }
}
const campsRaw = await fromEdge('campaigns', 'name,effective_status,objective,daily_budget,lifetime_budget', campIds, STATUS_PARAM);

// Шаблон переписки (готовое сообщение клиента) Meta может хранить вне object_story_spec.
// Пробуем доп. поля креатива по одному: какие API примет — дочитываем для креативов объявлений с переписками.
{
  // объявления, ведущие в переписку: Meta засчитала переписку ИЛИ ад-сет ведёт в Messenger / WhatsApp / Instagram Direct
  const MSG_DT = /(MESSENGER|WHATSAPP|INSTAGRAM_DIRECT|MESSAGING)/;
  const convAds = new Set([...rows.filter((r) => r[6] > 0).map((r) => r[1]),
    ...adIds.filter((id) => MSG_DT.test(adsetsRaw[idMap[id]?.adset]?.destination_type || ''))]);
  const convCr = [...new Set([...convAds].map((id) => adsRaw[id]?.creative?.id).filter(Boolean))];
  const EXTRA_CR = ['page_welcome_message', 'messenger_sponsored_message', 'platform_customizations', 'degrees_of_freedom_spec', 'contextual_multi_ads'];
  const okF = [];
  if (convCr[0]) for (const f of EXTRA_CR) {
    try { await graph(url(convCr[0], { fields: f })); okF.push(f); } catch { /* поле недоступно */ }
  }
  if (okF.length) for (const cid of convCr.slice(0, 80)) {
    try { const x = await graph(url(cid, { fields: okF.join(',') })); if (crRaw[cid]) crRaw[cid]._extra = x; } catch { /* пропуск */ }
  }
  console.log(`🔎 Креативов с перепиской: ${convCr.length}; доп. поля шаблона: ${okF.join(', ') || 'нет'}`);
  globalThis.__convCr = convCr;
}

// Превью и видео: берём лучшую доступную картинку из всех мест, где Meta её хранит
const mediaOf = (c) => {
  const s = c.object_story_spec || {}, af = c.asset_feed_spec || {};
  const vid = c.video_id || s.video_data?.video_id || af.videos?.[0]?.video_id || null;
  const img = c.image_url || s.video_data?.image_url || af.videos?.[0]?.thumbnail_url || s.link_data?.picture
    || s.link_data?.child_attachments?.[0]?.picture || af.images?.[0]?.url || null;
  return { vid, img };
};
const videoIds = [...new Set(Object.values(crRaw).map((c) => mediaOf(c).vid).filter(Boolean))];
const vidRaw = videoIds.length
  ? await fromEdge('advideos', 'picture,source,permalink_url,thumbnails{uri,is_preferred,width}', videoIds)
  : {};
const videoThumb = (v) => {
  const t = v?.thumbnails?.data || [];
  return (t.find((x) => x.is_preferred) || [...t].sort((a, b) => (b.width || 0) - (a.width || 0))[0])?.uri || v?.picture || null;
};
console.log(`  видео: ${Object.keys(vidRaw).length} из ${videoIds.length}${Object.keys(vidRaw).length ? '' : ' (обложки берутся из креативов)'}`);

// Шаблоны переписки из креатива: приветствие, быстрые ответы (ice breakers), готовое сообщение клиента (autofill/prefill)
function templatesOf(c) {
  const out = new Set();
  const TXT = /(text|title|content|message|body|prefill|autofill|greeting|response|question)/i;
  const CTX = /(welcome|prefill|pre_fill|autofill|auto_fill|ice_?breaker|template|greeting|message_extension|whatsapp|messenger)/i;
  // inCtx = строка лежит внутри блока шаблона переписки (welcome/prefill/ice breakers…)
  const walk = (x, key = '', inCtx = false) => {
    if (x == null) return;
    const ctx = inCtx || CTX.test(key);
    if (typeof x === 'string') {
      if (/^[\[{]/.test(x.trim())) { try { return walk(JSON.parse(x), key, ctx); } catch { /* не JSON */ } }
      if (ctx && TXT.test(key) && x.trim().length >= 6 && !/^https?:/.test(x) && !/^[A-Z_]+$/.test(x.trim())) out.add(x.trim().slice(0, 300));
      return;
    }
    if (Array.isArray(x)) return x.forEach((v) => walk(v, key, ctx));
    if (typeof x === 'object') for (const [k, v] of Object.entries(x)) walk(v, k, ctx);
  };
  // Весь креатив, но берём только тексты внутри блоков шаблона переписки
  walk(c.object_story_spec); walk(c.asset_feed_spec);
  walk(c.page_welcome_message, 'page_welcome_message', true);
  if (c._extra) for (const [k, v] of Object.entries(c._extra)) if (k !== 'id') walk(v, k, /welcome|sponsored_message/.test(k));
  return [...out];
}

const textOf = (c) => {
  const s = c.object_story_spec || {};
  return {
    body: c.body || s.link_data?.message || s.video_data?.message || c.asset_feed_spec?.bodies?.[0]?.text || null,
    title: c.title || s.link_data?.name || s.video_data?.title || c.asset_feed_spec?.titles?.[0]?.text || null,
  };
};

const GENDER = { 1: 'Мужчины', 2: 'Женщины' };
const names = (arr) => (arr || []).map((x) => x.name).filter(Boolean);
function summarizeTargeting(t = {}, adset = {}) {
  const out = [];
  const adv = t.targeting_automation?.advantage_audience === 1;
  const ageTxt = (a, b) => `${a ?? 18}–${b ?? 65}${(b ?? 65) >= 65 ? '+' : ''}`;
  // При Advantage+ аудитории age_min/age_max — технические рамки (18–65), а настройка рекламодателя лежит в age_range
  if (adv) {
    if (Array.isArray(t.age_range) && t.age_range.length === 2) out.push(['Возраст (рекомендация)', ageTxt(t.age_range[0], t.age_range[1])]);
    else out.push(['Возраст (рекомендация)', 'API не передаёт']);
    out.push(['Мин. возраст (жёсткий)', String(t.age_min ?? 18)]);
  } else if (t.age_min || t.age_max) out.push(['Возраст', ageTxt(t.age_min, t.age_max)]);
  out.push([adv && t.genders?.length === 1 ? 'Пол (рекомендация)' : 'Пол', t.genders?.length === 1 ? GENDER[t.genders[0]] : 'Все']);
  const g = t.geo_locations || {};
  const geo = [...(g.countries || []), ...names(g.regions), ...names(g.cities).map((c, i) => {
    const r = g.cities[i]?.radius; return r ? `${c} +${r} ${g.cities[i].distance_unit === 'mile' ? 'mi' : 'км'}` : c;
  }), ...(g.custom_locations || []).map((l) => l.name || `${l.latitude?.toFixed?.(2)},${l.longitude?.toFixed?.(2)} +${l.radius}км`)];
  if (geo.length) out.push(['Гео', geo.join(', ')]);
  const xg = t.excluded_geo_locations;
  if (xg) out.push(['Исключить гео', [...(xg.countries || []), ...names(xg.regions), ...names(xg.cities)].join(', ')]);
  const flex = (t.flexible_spec || []).map((spec) => Object.values(spec).flat().map((x) => x?.name).filter(Boolean).join(', ')).filter(Boolean);
  if (flex.length) out.push([adv ? 'Интересы (рекомендация)' : 'Интересы', flex.join('  И  ')]);
  const exc = Object.values(t.exclusions || {}).flat().map((x) => x?.name).filter(Boolean);
  if (exc.length) out.push(['Исключить интересы', exc.join(', ')]);
  if (t.custom_audiences?.length) out.push([adv ? 'Аудитории (рекомендация)' : 'Аудитории', names(t.custom_audiences).join(', ')]);
  if (t.excluded_custom_audiences?.length) out.push(['Исключить аудитории', names(t.excluded_custom_audiences).join(', ')]);
  if (t.locales?.length) out.push(['Языки', t.locales.map((k) => LOCALE.get(Number(k)) || `ID ${k}`).join(', ')]);
  const pl = t.publisher_platforms;
  if (pl?.length) {
    const pos = [...(t.instagram_positions || []).map((p) => `ig:${p}`), ...(t.facebook_positions || []).map((p) => `fb:${p}`)];
    out.push(['Плейсменты', pl.join(', ') + (pos.length ? ` (${pos.join(', ')})` : '')]);
  } else out.push(['Плейсменты', 'Advantage+ (авто)']);
  if (t.device_platforms?.length) out.push(['Устройства', t.device_platforms.join(', ')]);
  if (t.user_os?.length) out.push(['ОС', t.user_os.join(', ')]);
  if (t.targeting_automation?.advantage_audience === 1) out.push(['Advantage+ аудитория', 'вкл.']);
  if (adset.optimization_goal) out.push(['Оптимизация', adset.optimization_goal]);
  if (adset.destination_type) out.push(['Куда ведёт', adset.destination_type]);
  return out;
}

const budget = (o) => (o?.daily_budget ? `${Number(o.daily_budget) / 100}/день` : o?.lifetime_budget ? `${Number(o.lifetime_budget) / 100} всего` : null);

console.log('🎯 Аудитории (сырые поля возраста из API):');
for (const id of adsetIds) {
  const t = adsetsRaw[id]?.targeting || {};
  const ageKeys = Object.fromEntries(Object.entries(t).filter(([k]) => /age|gender|automation|relax/i.test(k)));
  console.log(`   ${adsetsRaw[id]?.name || id}: ${JSON.stringify(ageKeys)}`);
}

const ads = {};
for (const id of adIds) {
  const a = adsRaw[id] || {};
  const c = crRaw[a.creative?.id] || {};
  const tx = textOf(c);
  ads[id] = {
    n: a.name || `Объявление ${id}`,
    as: idMap[id].adset,
    c: idMap[id].campaign,
    s: a.effective_status || 'DELETED',
    th: mediaOf(c).img || videoThumb(vidRaw[mediaOf(c).vid]) || c.thumbnail_url || null,
    ty: mediaOf(c).vid ? 'VIDEO' : c.object_type || null,
    vs: vidRaw[mediaOf(c).vid]?.source || null,
    ig: c.instagram_permalink_url || null,
    fb: c.effective_object_story_id ? `https://www.facebook.com/${c.effective_object_story_id}` : null,
    vp: vidRaw[mediaOf(c).vid]?.permalink_url ? `https://www.facebook.com${vidRaw[mediaOf(c).vid].permalink_url.replace(/^https?:\/\/[^/]+/, '')}` : null,
    ti: tx.title,
    bo: tx.body ? tx.body.slice(0, 600) : null,
    cta: c.call_to_action_type || null,
    pa: personaTxt(personas[id]),
    tpl: templatesOf(c),
  };
}
const adsets = Object.fromEntries(adsetIds.map((id) => {
  const a = adsetsRaw[id] || {};
  return [id, {
    n: a.name || `Ад-сет ${id}`,
    c: Object.values(idMap).find((m) => m.adset === id)?.campaign,
    s: a.effective_status || 'DELETED',
    tg: (() => {
      const tg = summarizeTargeting(a.targeting, a);
      const ps = [...new Set(adIds.filter((x) => idMap[x].adset === id).map((x) => personaTxt(personas[x])).filter(Boolean))];
      if (ps.length) tg.unshift(['Возраст/пол по креативам', ps.join(' | ')]);
      return tg;
    })(),
    b: budget(a),
    dt: a.destination_type || null,
  }];
}));
const campaigns = Object.fromEntries(campIds.map((id) => [id, {
  n: campsRaw[id]?.name || `Кампания ${id}`,
  s: campsRaw[id]?.effective_status || 'DELETED',
  o: campsRaw[id]?.objective || null,
  b: budget(campsRaw[id]),
}]));

const folTotal = rows.reduce((a, r) => a + r[9], 0), pvTotal = rows.reduce((a, r) => a + r[10], 0);
const hasFollows = folTotal > 0 && (EXTRA.includes('instagram_profile_follow') || followTypes.size > 0);
console.log(hasFollows
  ? `👥 Подписчики: ${folTotal} (источник: ${EXTRA.includes('instagram_profile_follow') ? 'instagram_profile_follow' : [...followTypes].join(', ')})`
  : '👥 Подписчики: Meta API не отдаёт подписки для этого кабинета — пункт скрыт в дашборде');
console.log(pvTotal > 0 ? `👤 Посещения профиля Instagram: ${pvTotal}` : '👤 Посещения профиля Instagram: нет данных — пункт скрыт');
// 4. Заявки из лид-форм Meta (для сверки с CRM). Нужны права leads_retrieval + доступ к Странице.
//    Телефон/email используются только для сопоставления с CRM и в дашборд не попадают.
// Объявления, из которых могли прийти заявки: где Meta засчитала лиды + ВСЕ объявления лидовых кампаний
// (статистика Meta считает лиды по своей атрибуции и может показать 0 там, где заявки есть)
const LEAD_OBJ = /(LEAD|OUTCOME_LEADS|LEAD_GENERATION)/i;
const leadCamps = new Set(Object.entries({ ...(ALL.campaigns || {}), ...campsRaw }).filter(([, c]) => LEAD_OBJ.test(c.objective || '') || /\bLEADS?\b/i.test(c.name || '')).map(([id]) => id));
const leadAdIds = [...new Set([
  ...rows.filter((r) => r[8] > 0).map((r) => r[1]),
  ...Object.entries(ALL.ads || {}).filter(([, a]) => leadCamps.has(a.campaign_id)).map(([id]) => id),
  ...Object.entries(adsRaw).filter(([, a]) => leadCamps.has(a.campaign_id)).map(([id]) => id),
])];
const leadforms = { access: null, error: null, leads: [] };
if (leadAdIds.length) {
  const sinceTs = Math.floor(new Date(`${since}T00:00:00Z`).getTime() / 1000);
  for (const id of leadAdIds) {
    try {
      const list = await paged(url(`${id}/leads`, {
        fields: 'id,created_time,ad_id,adset_id,campaign_id,form_id,is_organic,field_data',
        filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: sinceTs }]),
        limit: '100',
      }));
      leadforms.access = true;
      for (const x of list) {
        const fd = Object.fromEntries((x.field_data || []).map((f) => [String(f.name).toLowerCase(), (f.values || [])[0]]));
        const phone = String(fd.phone_number || fd.phone || fd['número_de_teléfono'] || '').replace(/\D/g, '').slice(-9) || null;
        const email = String(fd.email || '').trim().toLowerCase() || null;
        leadforms.leads.push({ id: x.id, d: dateInTz(new Date(x.created_time), tz), t: new Date(x.created_time).toLocaleTimeString('ru-RU', { timeZone: cfg.timezone || 'Europe/Madrid', hour: '2-digit', minute: '2-digit' }), ad: x.ad_id || id, adset: x.adset_id || null, campaign: x.campaign_id || null, form: x.form_id || null, organic: !!x.is_organic, phone, email });
      }
    } catch (e) {
      leadforms.access = false; leadforms.error = e.message;
      break;
    }
  }
  // названия форм — чтобы в сверке было видно, из какой формы заявка
  leadforms.forms = {};
  for (const fid of [...new Set(leadforms.leads.map((x) => x.form).filter(Boolean))]) {
    try { leadforms.forms[fid] = (await graph(url(fid, { fields: 'name' }))).name || null; } catch { /* нет доступа к форме */ }
  }
  console.log(leadforms.access
    ? `📝 Заявок в лид-формах Meta: ${leadforms.leads.length} (по ${leadAdIds.length} объявлениям)`
    : `📝 Лид-формы Meta не читаются: ${String(leadforms.error).slice(0, 140)}\n   → нужен токен с leads_retrieval и доступом к Странице (README, шаг 2б). Сверка будет неполной.`);
}

const withTpl = Object.values(ads).filter((a) => a.tpl?.length);
const allTpl = [...new Set(withTpl.flatMap((a) => a.tpl))];
console.log('📨 Ад-сеты, ведущие в переписку (куда ведёт → шаблоны в объявлениях):');
for (const [id, a] of Object.entries(adsets)) {
  if (!/(MESSENGER|WHATSAPP|INSTAGRAM_DIRECT|MESSAGING)/.test(a.dt || '')) continue;
  const its = Object.values(ads).filter((x) => x.as === id);
  console.log(`  ${campaigns[a.c]?.n || a.c} / ${a.n} [${a.dt}, ${a.s}]: объявлений ${its.length}, с шаблоном ${its.filter((x) => x.tpl?.length).length}`);
}
console.log(`💬 Шаблоны переписки найдены в ${withTpl.length} из ${Object.keys(ads).length} объявлений, разных текстов: ${allTpl.length}`);
allTpl.slice(0, 30).forEach((t) => console.log(`  «${t.replace(/\s+/g, ' ').slice(0, 90)}»`));
{
  const noTpl = (globalThis.__convCr || []).filter((cid) => !templatesOf(crRaw[cid] || {}).length);
  if (noTpl.length) console.log(`  Креативов в переписку без найденного шаблона: ${noTpl.length}. Карта их текстовых полей (ищем, где лежит шаблон):`);
  for (const cid of noTpl.slice(0, 4)) {
    const leaf = [];
    const walk = (x, p) => {
      if (x == null) return;
      if (typeof x === 'string') { const t = x.trim(); if (/^[\[{]/.test(t)) { try { return walk(JSON.parse(t), p + '(json)'); } catch {} } if (t.length >= 4 && !/^https?:/.test(t)) leaf.push(`${p} = ${t.replace(/\s+/g, ' ').slice(0, 70)}`); return; }
      if (Array.isArray(x)) return x.forEach((v, i) => walk(v, `${p}[${i}]`));
      if (typeof x === 'object') for (const [k, v] of Object.entries(x)) if (!/(url|hash|image|thumbnail|video_id|picture)$/i.test(k)) walk(v, p ? `${p}.${k}` : k);
    };
    const c = crRaw[cid] || {};
    walk({ object_story_spec: c.object_story_spec, asset_feed_spec: c.asset_feed_spec, extra: c._extra }, '');
    console.log(`  креатив ${cid}:`); leaf.slice(0, 40).forEach((x) => console.log(`    ${x}`));
  }
}

console.log('🔎 Типы действий в кабинете (для настройки config.json → meta):');
console.log('   ' + [...seenActions].sort().join('\n   '));

// Все объявления кабинета (в т. ч. без показов в периоде): ad → [ад-сет, кампания] — чтобы ID из «Статистики» Kommo всегда находился
const adIndex = {};
for (const [id, a] of Object.entries(ALL.ads || {})) if (a.campaign_id) adIndex[id] = [a.adset_id || null, a.campaign_id, a.name || null];
for (const [id, a] of Object.entries(adsRaw)) if (a.campaign_id) adIndex[id] = [a.adset_id || null, a.campaign_id, a.name || null];
console.log(`🗂️ Объявлений в кабинете для сопоставления с CRM: ${Object.keys(adIndex).length}`);

await writeJson('meta.json', {
  adIndex,
  account: { id: ACC, name: account.name, currency: account.currency, timezone: tz },
  range: { since, until },
  rows, demo, ads, adsets, campaigns,
  follows: hasFollows,
  leadforms,
  visits: pvTotal > 0,
});
console.log(`✅ Meta: ${rows.length} строк, ${adIds.length} объявлений, ${adsetIds.length} ад-сетов, ${campIds.length} кампаний`);
