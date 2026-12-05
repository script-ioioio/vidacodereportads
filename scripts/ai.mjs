// Выводы Claude: сводка по данным дашборда → Anthropic Messages API → блок «00 / Выводы Claude».
// В Claude уходят только агрегаты (кампании, аудитории, объявления, этапы CRM) —
// без имён, телефонов, текстов переписок и ID сделок.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { addDays } from './lib.mjs';

const R = { spend: 2, impr: 3, clicks: 4, link: 5, conv: 6, reply: 7, lead: 8, fol: 9, visits: 10, sl: 11 };
const RES = { conv: R.conv, lead: R.lead, sl: R.sl, link: R.link, fol: R.fol, clicks: R.clicks, impr: R.impr };
const RES_NAME = { conv: 'переписки', lead: 'лиды (лид-форма)', sl: 'лиды с сайта', link: 'клики по ссылке', fol: 'подписчики', clicks: 'клики', impr: 'показы' };
const r2 = (x) => Math.round(x * 100) / 100;
const div = (a, b) => (b ? a / b : null);

function aggregate(data, from, to) {
  const goalRes = (cid) => data.goals[data.campaigns[cid]?.goal]?.r || 'link';
  const m = { camp: new Map(), adset: new Map(), ad: new Map(), tot: null };
  const blank = () => ({ spend: 0, impr: 0, link: 0, res: 0, conv: 0, lead: 0, sl: 0, crm: 0, qual: 0, sales: 0, rev: 0 });
  const add = (map, k, f) => { if (!map.has(k)) map.set(k, blank()); f(map.get(k)); };
  m.tot = blank();
  for (const r of data.rows) {
    if (r[0] < from || r[0] > to) continue;
    const a = data.ads[r[1]] || {}; const cid = a.c;
    const res = r[RES[goalRes(cid)]] || 0;
    const f = (x) => { x.spend += r[R.spend]; x.impr += r[R.impr]; x.link += r[R.link]; x.res += res; x.conv += r[R.conv]; x.lead += r[R.lead]; x.sl += r[R.sl] || 0; };
    f(m.tot); add(m.camp, cid, f); add(m.adset, a.as, f); add(m.ad, r[1], f);
  }
  // CRM: только сделки с рекламы Meta (каналы 1–4)
  for (const l of data.kommo?.leads || []) {
    if (l[0] < from || l[0] > to || l[7] > 4) continue;
    const f = (x) => { x.crm++; if (l[4] === 1 || l[4] === 2) x.qual++; if (l[4] === 2) { x.sales++; x.rev += l[5] || 0; } };
    f(m.tot);
    const cid = l[3] || data.ads[l[1]]?.c || data.adsets[l[2]]?.c;
    if (cid) add(m.camp, cid, f);
    if (l[2]) add(m.adset, l[2], f);
    if (l[1]) add(m.ad, l[1], f);
  }
  return m;
}

function fmtRow(x, resName) {
  return {
    расход: r2(x.spend), показы: x.impr, CPM: r2(div(x.spend * 1000, x.impr) ?? 0), CTR_ссылка_проц: r2((div(x.link, x.impr) ?? 0) * 100),
    результат: resName ? `${x.res} (${resName})` : x.res, цена_результата: x.res ? r2(x.spend / x.res) : null,
    CRM_лиды: x.crm, квал: x.qual, продажи: x.sales, выручка: r2(x.rev),
    цена_квала: x.qual ? r2(x.spend / x.qual) : null,
  };
}

export function buildSummary(data, cfg) {
  const until = data.range.until;
  const w7 = [addDays(until, -6), until], p7 = [addDays(until, -13), addDays(until, -7)], w30 = [addDays(until, -29), until];
  const A7 = aggregate(data, ...w7), P7 = aggregate(data, ...p7), A30 = aggregate(data, ...w30);
  const resName = (cid) => RES_NAME[data.goals[data.campaigns[cid]?.goal]?.r || 'link'];
  const camps = [...A30.camp.entries()].filter(([k, x]) => k && x.spend > 0).sort((a, b) => b[1].spend - a[1].spend).map(([cid, x]) => ({
    кампания: data.campaigns[cid]?.n, услуга: data.campaigns[cid]?.svc, цель: data.goals[data.campaigns[cid]?.goal]?.l, статус: data.campaigns[cid]?.s,
    за_30_дней: fmtRow(x, resName(cid)),
    за_7_дней: A7.camp.has(cid) ? fmtRow(A7.camp.get(cid), resName(cid)) : null,
    предыдущие_7_дней: P7.camp.has(cid) ? fmtRow(P7.camp.get(cid), resName(cid)) : null,
  }));
  const adsets = [...A30.adset.entries()].filter(([k, x]) => k && x.spend > 0).sort((a, b) => b[1].spend - a[1].spend).slice(0, 30).map(([id, x]) => ({
    кампания: data.campaigns[data.adsets[id]?.c]?.n, аудитория: data.adsets[id]?.n, статус: data.adsets[id]?.s,
    настройки: (data.adsets[id]?.tg || []).slice(0, 6).map(([k, v]) => `${k}: ${v}`).join('; '),
    за_30_дней: fmtRow(x, resName(data.adsets[id]?.c)),
  }));
  const ads = [...A30.ad.entries()].filter(([k, x]) => k && x.spend > 0).sort((a, b) => b[1].spend - a[1].spend).slice(0, 40).map(([id, x]) => ({
    объявление: data.ads[id]?.n, аудитория: data.adsets[data.ads[id]?.as]?.n, кампания: data.campaigns[data.ads[id]?.c]?.n,
    тип: data.ads[id]?.ty === 'VIDEO' ? 'видео' : 'статика', заголовок: data.ads[id]?.ti || undefined, текст: (data.ads[id]?.bo || '').slice(0, 160) || undefined,
    за_30_дней: fmtRow(x, resName(data.ads[id]?.c)),
  }));
  const days = [];
  for (let d = addDays(until, -13); d <= until; d = addDays(d, 1)) {
    const a = aggregate(data, d, d).tot; days.push({ дата: d, расход: r2(a.spend), переписки: a.conv, лиды: a.lead + a.sl, CRM_лиды: a.crm });
  }
  // здоровье данных CRM
  const L = (data.kommo?.leads || []).filter((l) => l[0] >= w30[0]);
  const CH = { 1: 'Meta лид-форма', 2: 'Meta → WhatsApp', 3: 'Meta → Instagram', 4: 'Meta → Messenger/прочее', 5: 'Instagram органика', 6: 'WhatsApp органика', 7: 'Сайт', 8: 'Другое', 9: 'Messenger органика', 10: 'Telegram', 11: 'Google', 12: 'Комментарии', 13: 'Дубли', 14: 'Тестовые', 15: 'Возможно реклама', 16: 'Повтор того же клиента', 17: 'Реклама не подтверждена' };
  const byCh = {}; L.forEach((l) => { byCh[CH[l[7]] || l[7]] = (byCh[CH[l[7]] || l[7]] || 0) + 1; });
  const byStage = {}; L.filter((l) => l[7] <= 4).forEach((l) => { byStage[l[10] || '?'] = (byStage[l[10] || '?'] || 0) + 1; });
  const metaL = L.filter((l) => l[7] <= 4);
  return {
    валюта: data.account?.currency, последний_день_данных: until,
    итого: { за_7_дней: fmtRow(A7.tot), предыдущие_7_дней: fmtRow(P7.tot), за_30_дней: fmtRow(A30.tot) },
    кампании: camps, аудитории_топ30: adsets, объявления_топ40: ads, по_дням_14: days,
    CRM_30_дней: {
      сделки_по_источникам: byCh, сделки_с_рекламы_по_этапам: byStage,
      без_привязки_к_кампании: metaL.filter((l) => !l[3] && !l[2] && !l[1]).length,
      не_сверено_с_Meta: metaL.filter((l) => l[11] !== 1).length,
      заявок_лид_форм_нет_в_CRM: (data.recon?.forms || []).filter((x) => x[0] >= w30[0] && !x[4]).length,
    },
    правила_учёта: 'Квал = сделка на этапе «Квалифицированный лид» или правее; отказ — квал, только если закрыт с квал-этапа. Продажа = была или есть на этапе «Пришёл в клинику». Выручка = поле «Бюджет». В CRM-метриках только сделки, 100% пришедшие с рекламы Meta. Названия кампаний: «номер | TEST N | услуга | цель | площадка | CBO/ABO | бюджет | дата».',
  };
}

const SYSTEM = `Ты — сильный перформанс-маркетолог клиники VidaCode в Барселоне (услуги: NAD+, чек-апы, капельницы и др., языки EN/ES/RU, реклама в Meta: Facebook, Instagram, WhatsApp, Messenger; лиды и продажи в Kommo CRM).
Тебе дают агрегированные данные рекламного кабинета и CRM. Сделай выводы и конкретные рекомендации для медиабайера.
Правила:
- Опирайся только на переданные цифры. Не выдумывай данные. Указывай цифры в выводах.
- Учитывай размер выборки: при 1–5 лидах/продажах прямо пиши, что выводы предварительные.
- Главная цель бизнеса — квал. лиды и продажи по разумной цене, а не дешёвые клики или переписки. Сравнивай цену квала и продажи между кампаниями/аудиториями/креативами.
- Сравнивай последние 7 дней с предыдущими 7: что выросло, что упало, где выгорание (растёт CPM/частота, падает CTR).
- Рекомендации — конкретные действия: что выключить, куда перераспределить бюджет, что протестировать (аудитории, креативы, офферы, языки), что проверить в CRM.
- Для креативов учитывай правила модерации Meta (Health & Wellness): без медицинских обещаний, диагнозов, «до/после».
- Отдельно отметь проблемы с данными (сделки без привязки, не сверенные с Meta, заявки лид-форм, которых нет в CRM).
- Пиши по-русски, коротко и по делу, без воды.
Ответ — строго один JSON-объект без markdown, по схеме:
{"headline": "главный вывод одной фразой",
 "summary": ["3–5 коротких пунктов: что происходит"],
 "good": [{"title": "...", "detail": "..."}],
 "bad": [{"title": "...", "detail": "..."}],
 "actions": [{"priority": "высокий|средний|низкий", "title": "что сделать", "detail": "почему и как, с цифрами"}],
 "data_issues": ["..."],
 "campaigns": [{"name": "точное название кампании", "verdict": "масштабировать|держать|оптимизировать|выключить|мало данных", "note": "1–2 предложения"}]}`;

export async function analyze(data, cfg) {
  const ai = cfg.ai || {};
  const key = process.env.ANTHROPIC_API_KEY;
  if (ai.enabled === false) return { skip: 'выключено в config.json → ai.enabled' };
  if (!key) return { skip: 'нет секрета ANTHROPIC_API_KEY' };
  const summary = buildSummary(data, cfg);
  const body = {
    model: ai.model || 'claude-sonnet-5-5',
    max_tokens: ai.maxTokens || 6000,
    system: SYSTEM + (ai.extraInstructions ? `\nДополнительно: ${ai.extraInstructions}` : ''),
    messages: [{ role: 'user', content: `Данные дашборда (JSON):\n${JSON.stringify(summary)}` }],
  };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const j = await res.json();
      if (!res.ok) {
        lastErr = `${res.status}: ${j?.error?.message || JSON.stringify(j).slice(0, 200)}`;
        if ([429, 500, 529].includes(res.status)) { await new Promise((r) => setTimeout(r, 20000 * (attempt + 1))); continue; }
        break;
      }
      const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
      return { at: new Date().toISOString(), model: j.model || body.model, period: data.range.until, ...json, usage: j.usage };
    } catch (e) { lastErr = e.message; }
  }
  return { error: lastErr };
}

// Предыдущие выводы с опубликованного дашборда — чтобы не звать Claude на каждом запуске
export async function previousInsights(cfg) {
  const repo = process.env.GITHUB_REPOSITORY; // owner/repo
  const base = cfg.ai?.pagesUrl || (repo ? `https://${repo.split('/')[0].toLowerCase()}.github.io/${repo.split('/')[1]}/` : null);
  if (!base || !process.env.DASHBOARD_PASSWORD) return null;
  try {
    const res = await fetch(new URL('data.enc.json', base), { cache: 'no-store' });
    if (!res.ok) return null;
    const e = await res.json();
    const raw = Buffer.from(e.ct, 'base64');
    const key = crypto.pbkdf2Sync(process.env.DASHBOARD_PASSWORD, Buffer.from(e.salt, 'base64'), e.iter, 32, 'sha256');
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64'));
    d.setAuthTag(raw.subarray(raw.length - 16));
    const gz = Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]);
    return JSON.parse(zlib.gunzipSync(gz).toString()).ai || null;
  } catch { return null; }
}
