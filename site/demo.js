// Демо-данные: открываются по адресу …/?demo (без пароля, все цифры выдуманы).
window.demoData = function () {
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const addDays = (ymd, n) => { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const until = new Date().toISOString().slice(0, 10), since = addDays(until, -89);
  const goals = {
    MESSAGE: { l: 'Переписки', r: 'conv' }, SITE: { l: 'Лиды с сайта', r: 'sl' }, LEADS: { l: 'Лид-форма', r: 'lead' }, TRAFFIC: { l: 'Трафик', r: 'link' },
    FOLLOWERS: { l: 'Подписчики', r: 'fol' }, OTHER: { l: 'Другое', r: 'link' },
  };
  const C = [
    ['003 | TEST 2 | TRAFFIC | INSTAGRAM | CBO | $10/DAY | ANDROID | 26.11.26', 'Без услуги', 'TRAFFIC', 'INSTAGRAM', 'CBO', 'ANDROID', 'ACTIVE', 10],
    ['006 | TEST 3 | NAD+ | MESSAGE | INSTAGRAM AND FB | ABO | ALL DEVICES | $21/DAY | 02.12.26', 'NAD+', 'MESSAGE', 'INSTAGRAM AND FB', 'ABO', 'ALL DEVICES', 'ACTIVE', 21],
    ['004 | TEST 3 | NAD+ | LEADS FORM | INSTAGRAM AND FB | CBO | ALL DEVICES | $25/DAY | 01.12.26', 'NAD+', 'LEADS', 'INSTAGRAM AND FB', 'CBO', 'ALL DEVICES', 'ACTIVE', 25],
    ['007 | CHEQUEO | MESSAGE | INSTAGRAM AND FB | CBO | ALL DEVICES | $30/DAY | 10.10.26', 'CHEQUEO', 'MESSAGE', 'INSTAGRAM AND FB', 'CBO', 'ALL DEVICES', 'ACTIVE', 30],
    ['008 | RECOVERY PADEL | MESSAGE | INSTAGRAM | ABO | IOS | $15/DAY | 05.09.26', 'RECOVERY PADEL', 'MESSAGE', 'INSTAGRAM', 'ABO', 'IOS', 'PAUSED', 15],
    ['009 | GOTEROS | LEADS FORM | FB | CBO | ALL DEVICES | $18/DAY | 20.09.26', 'GOTEROS', 'LEADS', 'FB', 'CBO', 'ALL DEVICES', 'ACTIVE', 18],
    ['010 | CHEQUEO | WEBSITE | INSTAGRAM AND FB | CBO | ALL DEVICES | $20/DAY | 15.11.26', 'CHEQUEO', 'SITE', 'INSTAGRAM AND FB', 'CBO', 'ALL DEVICES', 'ACTIVE', 20],
  ];
  const AUD = [
    ['Барселона 30–55 · широкая', [['Возраст', '30–55'], ['Пол', 'Все'], ['Гео', 'Barcelona +25 км'], ['Плейсменты', 'Advantage+ (авто)'], ['Advantage+ аудитория', 'вкл.'], ['Оптимизация', 'CONVERSATIONS'], ['Куда ведёт', 'WHATSAPP']]],
    ['Wellness + спорт · интересы', [['Возраст', '28–50'], ['Пол', 'Женщины'], ['Гео', 'ES, Barcelona +40 км'], ['Интересы', 'Wellness, Yoga, Padel, Biohacking  И  Предприниматели'], ['Плейсменты', 'instagram, facebook (ig:stream, ig:story, ig:reels)'], ['Оптимизация', 'CONVERSATIONS']]],
    ['LAL 3% · клиенты', [['Возраст', '25–60'], ['Пол', 'Все'], ['Гео', 'ES'], ['Аудитории', 'LAL 3% — Клиенты Kommo'], ['Исключить аудитории', 'Клиенты Kommo'], ['Плейсменты', 'Advantage+ (авто)']]],
  ];
  const hues = ['#d7e6e1', '#e5def2', '#cfe5e8', '#eee6d4', '#dfe9df', '#e6e0ef'];
  const campaigns = {}, adsets = {}, ads = {}, rows = [], leads = [];
  const demo = { ag: [], pd: [] };
  const G = [['female', 0.62, 1.15], ['male', 0.35, 0.8], ['unknown', 0.03, 1]];
  const A = [['18-24', 0.06, 0.8], ['25-34', 0.27, 0.9], ['35-44', 0.33, 1.25], ['45-54', 0.22, 1.2], ['55-64', 0.09, 0.85], ['65+', 0.03, 0.7]];
  const PL = [['instagram · feed', 0.34, 1.1], ['instagram · instagram_stories', 0.27, 1], ['instagram · instagram_reels', 0.22, 0.9], ['facebook · feed', 0.12, 1], ['facebook · facebook_reels', 0.05, 0.7]];
  const DV = [['iphone', 0.58, 1.1], ['android_smartphone', 0.36, 0.9], ['ipad', 0.03, 1], ['desktop', 0.03, 0.6]];
  const PAIRS = { ag: [A, G], pd: [PL, DV] };
  let n = 0;
  C.forEach(([name, svc, goal, plat, bud, dev, st, budget], ci) => {
    const cid = 'c' + ci;
    campaigns[cid] = { n: name, s: st, o: null, svc, goal, plat, bud, dev, b: `${budget}/день` };
    const daily = {};
    for (let j = 0; j < 2; j++) {
      const asid = `${cid}s${j}`, A = AUD[(ci + j) % AUD.length];
      adsets[asid] = { n: A[0], c: cid, s: st === 'ACTIVE' && !(ci === 3 && j === 1) ? 'ACTIVE' : 'PAUSED', tg: A[1], b: null };
      for (let k = 0; k < 3; k++) {
        const id = `${asid}a${k}`; n++;
        const ty = ['VIDEO', 'PHOTO', 'SHARE'][k];
        const col = hues[n % hues.length];
        const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 600 600'><rect width='600' height='600' fill='${col}'/><circle cx='420' cy='190' r='120' fill='white' opacity='.5'/><circle cx='190' cy='330' r='70' fill='#8a7db3' opacity='.18'/><text x='48' y='470' font-family='sans-serif' font-size='44' fill='#152731'>${svc === 'Без услуги' ? 'vidacode' : svc}</text><text x='48' y='520' font-family='sans-serif' font-size='24' fill='#152731' opacity='.6'>Креатив ${n} · ${ty.toLowerCase()}</text></svg>`;
        ads[id] = {
          n: `${String(n).padStart(2, '0')} | ${['VIDEO', 'STATIC', 'CAROUSEL'][k]} | ${svc === 'Без услуги' ? 'BRAND' : svc}`, as: asid, c: cid,
          s: adsets[asid].s === 'ACTIVE' && !(k === 2 && j === 1) ? 'ACTIVE' : 'PAUSED',
          th: 'data:image/svg+xml,' + encodeURIComponent(svg), ty,
          ti: 'Primero medimos, luego actuamos', bo: 'Cada persona tiene un código distinto. Escríbenos por WhatsApp y te contamos cómo empezar con el diagnóstico.', cta: 'WHATSAPP_MESSAGE',
        };
        const q = 0.55 + rnd() * 1.3;
        const start = addDays(until, -Math.round(30 + rnd() * 59));
        for (let d = start; d <= until; d = addDays(d, 1)) {
          if (ads[id].s !== 'ACTIVE' && d > addDays(until, -15)) continue;
          const spend = Math.round((budget / 6) * (0.6 + rnd() * 0.8) * 100) / 100;
          const impr = Math.round(spend * (70 + rnd() * 70)), link = Math.round(impr * (0.007 + rnd() * 0.012) * q);
          const conv = goal === 'MESSAGE' ? Math.round(link * (0.2 + rnd() * 0.25) * q) : 0;
          const lead = goal === 'LEADS' ? Math.round(link * (0.08 + rnd() * 0.1) * q) : 0;
          const fol = Math.round(rnd() * 2);
          const sl = goal === 'SITE' ? Math.round(link * (0.05 + rnd() * 0.08) * q) : 0;
          const r = [d, id, spend, impr, Math.round(link * 1.5), link, conv, Math.round(conv * 0.7), lead, fol, Math.round(link * 0.15), sl];
          rows.push(r);
          const dd = (daily[d] ||= [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
          for (let x = 0; x < 10; x++) dd[x] += r[x + 2];
          const crmBase = conv + lead + sl;
          for (let x = 0; x < crmBase; x++) if (rnd() < 0.45) {
            const v = rnd(), stg = v < 0.12 ? 2 : v < 0.4 ? 1 : v < 0.62 ? 3 : 0;
            leads.push([d, id, asid, cid, stg, stg === 2 ? Math.round(250 + rnd() * 1400) : 0, 'ct' + Math.floor(rnd() * 900), goal === 'LEADS' ? 1 : goal === 'MESSAGE' ? (rnd() < 0.7 ? 2 : 3) : 4, 100000 + leads.length,
              goal === 'LEADS' ? 'источник: Facebook Lead Ads · кампания по: поле «рекламная кампания»' : goal === 'MESSAGE' ? 'шаблон приветствия: «Hola! Quiero saber más» · кампания по: шаблон приветствия' : 'тег META']);
          }
        }
      }
    }
    for (const [d, m] of Object.entries(daily)) {
      for (const [key, [X, Y]] of Object.entries(PAIRS)) {
        const cells = [];
        for (const x of X) for (const y of Y) cells.push([x[0], y[0], x[1] * y[1] * (0.75 + rnd() * 0.5), x[2] * y[2]]);
        const sum = cells.reduce((a, c) => a + c[2], 0);
        for (const [vx, vy, w, eff] of cells) {
          const sh = w / sum;
          if (sh * m[1] < 1) continue;
          demo[key].push([d, cid, vx, vy, Math.round(m[0] * sh * 100) / 100, Math.round(m[1] * sh), Math.round(m[2] * sh), Math.round(m[3] * sh),
            Math.round(m[4] * sh * eff), Math.round(m[5] * sh * eff), Math.round(m[6] * sh * eff), Math.round(m[7] * sh), Math.round(m[8] * sh), Math.round(m[9] * sh * eff)]);
        }
      }
    }
  });
  for (let d = since; d <= until; d = addDays(d, 1)) {
    if (rnd() < 0.4) leads.push([d, null, null, null, rnd() < 0.2 ? 2 : 0, 0, 'ct' + Math.floor(rnd() * 900), 4, 100000 + leads.length, 'текст: «anuncio» · кампания не найдена']);
    if (rnd() < 0.6) leads.push([d, null, null, null, rnd() < 0.15 ? 2 : 0, rnd() < 0.15 ? 600 : 0, 'ct' + Math.floor(rnd() * 900), 5, 100000 + leads.length, 'чат Instagram, признаков рекламы нет']);
    if (rnd() < 0.3) leads.push([d, null, null, null, rnd() < 0.3 ? 1 : 0, 0, null, 11, 100000 + leads.length, 'Google: «gclid»', rnd() < 0.3 ? 'Записан' : 'Новый лид']);
    if (rnd() < 0.15) leads.push([d, null, null, null, 3, 0, null, 13, 100000 + leads.length, 'дубль (Дубль) — не учитывается', 'Отказ']);
    if (rnd() < 0.25) leads.push([d, null, null, null, 3, 0, null, 12, 100000 + leads.length, 'комментарий в Instagram («Оставил(а) комментарий») — не лид', 'Отказ']);
    if (rnd() < 0.2) leads.push([d, null, null, null, 0, 0, null, 6, 100000 + leads.length, 'чат WhatsApp, признаков рекламы нет']);
  }
  return {
    v: 1, generatedAt: new Date().toISOString(),
    account: { id: 'act_000000', name: 'VidaCode · демо', currency: 'USD', timezone: 'Europe/Madrid' },
    range: { since, until }, follows: false, visits: true, goals, campaigns, adsets, ads, rows, demo, kommo: { enabled: true, domain: 'vidacode.kommo.com', leads: leads.map((l) => { const lq = l[4] === 1 && rnd() < 0.15; const id = l[4] === 2 ? 40 : lq ? 143 : l[4] === 1 ? (rnd() < 0.5 ? 20 : 30) : l[4] === 3 ? (rnd() < 0.7 ? 143 : 60) : (rnd() < 0.5 ? 10 : 15); const nm = { 10: 'Новые заявки', 15: 'Обработка заявки', 20: 'Квалифицированный лид', 30: 'Записан в клинику', 40: 'Пришел в клинику', 60: 'Appointment canceled – lost', 143: 'Отказ' }[id]; l[10] = nm; l[11] = l[11] ?? (rnd() < 0.6 ? 1 : 0); l[14] = l[4] === 2 || (l[4] === 1 && rnd() < 0.55) ? 1 : 0; l[12] = id; if (lq) l[13] = 'Новые заявки → Обработка заявки (02.12) → Квалифицированный лид (03.12) → Отказ (05.12) · ✓ квал: был на «Квалифицированный лид», потом отказ'; return l; }),
      stages: [[5, 'Неразобранное', 1, 10, '', 'Воронка'], [10, 'Новые заявки', 1, 20, '', 'Воронка'], [15, 'Обработка заявки', 1, 30, '', 'Воронка'], [20, 'Квалифицированный лид', 1, 40, 'q', 'Воронка'], [30, 'Записан в клинику', 1, 50, 'q', 'Воронка'], [40, 'Пришел в клинику', 1, 60, 's', 'Воронка'], [60, 'Appointment canceled – lost', 1, 70, 'l', 'Воронка'], [143, 'Отказ', 1, 11000, 'l', 'Воронка']] },
    recon: { access: true, forms: rows.filter((r) => r[8] > 0).flatMap((r) => Array.from({ length: r[8] }, (_, i) => [r[0], r[1], ads[r[1]].as, ads[r[1]].c, rnd() < 0.9 ? 1 : null, String(2600000000000000 + Math.floor(rnd() * 1e12))])) },
  };
};
