// Сводит Meta + Kommo в один набор данных, сжимает и шифрует паролем (AES-256-GCM),
// собирает папку dist/ для публикации на GitHub Pages.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ROOT, loadConfig, readJson, requireEnv } from './lib.mjs';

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
for (const c of Object.values(meta.campaigns)) Object.assign(c, parseName(c.n, c.o));

// --- Атрибуция сделок Kommo к объявлениям / ад-сетам / кампаниям
const norm = (s) => String(s ?? '').trim().toLowerCase();
const index = new Map(); // значение → { ad?, adset?, campaign? }
const put = (key, val) => { const k = norm(key); if (k && !index.has(k)) index.set(k, val); };
for (const [id, a] of Object.entries(meta.ads)) { put(id, { ad: id }); put(a.n, { ad: id }); }
for (const [id, a] of Object.entries(meta.adsets)) { put(id, { adset: id }); put(a.n, { adset: id }); }
for (const [id, c] of Object.entries(meta.campaigns)) { put(id, { campaign: id }); put(c.n, { campaign: id }); }

const kc = cfg.kommo;
const stageOf = (status) => {
  if (kc.wonStatusIds.includes(status)) return 2;
  if (kc.lostStatusIds.includes(status)) return 3;
  if (kc.qualifiedStatusIds.includes(status)) return 1;
  return 0;
};

let attributed = 0;
const leads = [];
if (kommo.enabled) {
  for (const l of kommo.leads) {
    if (l.d < meta.range.since || l.d > meta.range.until) continue;
    let hit = null;
    for (const f of kc.attributionFields) {
      const v = l.fields[norm(f)];
      if (v && index.has(norm(v))) { hit = index.get(norm(v)); break; }
    }
    let ad = hit?.ad || null;
    let adset = hit?.adset || (ad ? meta.ads[ad].as : null);
    let campaign = hit?.campaign || (adset ? meta.adsets[adset]?.c : null) || (ad ? meta.ads[ad].c : null);
    if (hit) attributed++;
    // [дата, ad_id, adset_id, campaign_id, этап(0 новый,1 квал,2 продажа,3 отказ), сумма, id контакта]
    leads.push([l.d, ad, adset, campaign, stageOf(l.status), l.price, l.contact || null]);
  }
  console.log(`🔗 Kommo: привязано к рекламе ${attributed} из ${leads.length} сделок`);
}

const data = {
  v: 1,
  generatedAt: new Date().toISOString(),
  account: meta.account,
  range: meta.range,
  goals: Object.fromEntries([...N.goals.map((g) => [g.key, { l: g.label, r: g.result }]), ['OTHER', { l: 'Другое', r: 'link' }]]),
  campaigns: meta.campaigns,
  adsets: meta.adsets,
  ads: meta.ads,
  rows: meta.rows,
  demo: meta.demo || {},
  follows: !!meta.follows,
  visits: !!meta.visits,
  kommo: { enabled: !!kommo.enabled, leads },
};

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
