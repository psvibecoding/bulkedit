import express from 'express';
import helmet from 'helmet';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { planChange } from './billing.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const app        = express();
const PORT       = Number(process.env.PORT || 8787);
const API_VERSION= process.env.SHOPIFY_API_VERSION || '2026-01';
const NODE_ENV   = process.env.NODE_ENV || 'development';
const IS_PROD    = NODE_ENV === 'production';
const ALLOWED_ORIGINS = [
  ...(process.env.ALLOWED_ORIGINS || (IS_PROD ? '' : 'http://localhost:8787,http://127.0.0.1:8787'))
    .split(',').map(v => v.trim()).filter(Boolean),
  ...(process.env.APP_URL ? [(process.env.APP_URL).replace(/\/$/, '')] : [])
].filter((v, i, a) => v && a.indexOf(v) === i);
const SHOPIFY_TIMEOUT_MS  = Number(process.env.SHOPIFY_TIMEOUT_MS || 15000);
const SHOPIFY_CLIENT_ID   = process.env.SHOPIFY_CLIENT_ID   || '';
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET || '';
const SHOPIFY_SCOPES      = process.env.SHOPIFY_SCOPES || 'read_products,write_products,read_inventory,write_inventory,read_locations';
const APP_URL             = (process.env.APP_URL || 'http://localhost:8787').replace(/\/$/, '');
const SCHED_SECRET        = process.env.SCHED_SECRET || '';
const SCHED_FILE          = process.env.SCHED_FILE || path.join(__dirname, 'schedules.json');
const RESEND_API_KEY      = process.env.RESEND_API_KEY || '';
const NOTIFY_FROM         = process.env.NOTIFY_FROM || 'noreply@lederly.com';
const NOTIFY_TZ           = process.env.NOTIFY_TZ   || 'UTC';
const CONTACT_TO          = process.env.CONTACT_TO  || '';
const PING_SECRET         = process.env.PING_SECRET || '';

// PostgreSQL pool (optional — falls back to file if DATABASE_URL not set)
const { Pool } = pg;
let dbPool = null;
if (process.env.DATABASE_URL) {
  dbPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false },
    max: 5,
  });
  dbPool.query(`CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    data JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`).catch(e => console.error('[db] init error:', e.message));
  dbPool.query(`CREATE TABLE IF NOT EXISTS store_plans (
    shop TEXT PRIMARY KEY,
    plan TEXT NOT NULL DEFAULT 'free',
    updated_at TIMESTAMPTZ DEFAULT NOW()
  )`).catch(e => console.error('[db] store_plans init error:', e.message));
  dbPool.query(`CREATE TABLE IF NOT EXISTS store_usage (
    shop TEXT NOT NULL,
    month TEXT NOT NULL,
    pushes INT NOT NULL DEFAULT 0,
    PRIMARY KEY (shop, month)
  )`).catch(e => console.error('[db] store_usage init error:', e.message));
  dbPool.query(`CREATE TABLE IF NOT EXISTS analytics_events (
    id BIGSERIAL PRIMARY KEY,
    event TEXT NOT NULL,
    shop TEXT,
    meta JSONB,
    ts TIMESTAMPTZ DEFAULT NOW()
  )`).catch(e => console.error('[db] analytics_events init error:', e.message));
  dbPool.query(`CREATE INDEX IF NOT EXISTS idx_ae_ts    ON analytics_events(ts)`).catch(() => {});
  dbPool.query(`CREATE INDEX IF NOT EXISTS idx_ae_event ON analytics_events(event)`).catch(() => {});
  dbPool.query(`CREATE INDEX IF NOT EXISTS idx_ae_shop  ON analytics_events(shop) WHERE shop IS NOT NULL`).catch(() => {});
  dbPool.query(`CREATE TABLE IF NOT EXISTS oauth_states (
    state TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`).catch(e => console.error('[db] oauth_states init error:', e.message));
  dbPool.query(`DELETE FROM oauth_states WHERE expires_at < NOW()`).catch(() => {});
  dbPool.query(`CREATE TABLE IF NOT EXISTS store_info (
    shop TEXT PRIMARY KEY,
    name TEXT,
    email TEXT,
    country_code TEXT,
    country TEXT,
    first_seen TIMESTAMPTZ DEFAULT NOW(),
    last_seen TIMESTAMPTZ DEFAULT NOW()
  )`).catch(e => console.error('[db] store_info init error:', e.message));
  dbPool.query(`ALTER TABLE store_info ADD COLUMN IF NOT EXISTS email TEXT`).catch(() => {});
  dbPool.query(`ALTER TABLE store_plans ADD COLUMN IF NOT EXISTS trial_ends_at TIMESTAMPTZ`).catch(() => {});
  dbPool.query(`ALTER TABLE store_plans ADD COLUMN IF NOT EXISTS shopify_charge_id TEXT`).catch(() => {});
  dbPool.query(`CREATE TABLE IF NOT EXISTS billing_sessions (
    state TEXT PRIMARY KEY,
    shop TEXT NOT NULL,
    plan TEXT NOT NULL,
    enc_token TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
  )`).catch(e => console.error('[db] billing_sessions init error:', e.message));
  dbPool.query(`DELETE FROM billing_sessions WHERE expires_at < NOW()`).catch(() => {});
}

// ── PLAN LIMITS ──────────────────────────────────────────────
const PLAN_SCHED_LIMIT = { beta: Infinity, basic: 0, starter: 5, pro: Infinity, pending: 0, expired: 0 };
const PLAN_PRO_FEATURES = new Set(['beta', 'pro']);
const PLAN_PRICES = {
  basic:   { name: 'Lederly Basic',  price: '4.99'  },
  starter: { name: 'Lederly Growth', price: '9.99'  },
  pro:     { name: 'Lederly Pro',    price: '19.99' },
};

async function getStorePlan(shop) {
  if (!dbPool) return 'beta';
  try {
    const r = await dbPool.query(
      'SELECT plan, trial_ends_at, shopify_charge_id FROM store_plans WHERE shop=$1', [shop]
    );
    if (!r.rows[0]) return 'pending';
    const { plan, trial_ends_at, shopify_charge_id } = r.rows[0];
    if (plan === 'beta') return 'beta';
    if (shopify_charge_id) return plan || 'basic';
    // Backward compat: stores that were given a server-side trial before this change
    if (trial_ends_at && new Date(trial_ends_at) > new Date()) return 'pro';
    if (plan === 'pending') return 'pending';
    return 'expired';
  } catch { return 'beta'; }
}

async function getTrialInfo(shop) {
  if (!dbPool) return { inTrial: false, trialEndsAt: null, daysLeft: 0, actualPlan: 'basic' };
  try {
    const r = await dbPool.query('SELECT plan, trial_ends_at FROM store_plans WHERE shop=$1', [shop]);
    const trialEndsAt = r.rows[0]?.trial_ends_at ? new Date(r.rows[0].trial_ends_at) : null;
    const inTrial = !!trialEndsAt && trialEndsAt > new Date();
    const daysLeft = inTrial ? Math.ceil((trialEndsAt - new Date()) / 86400000) : 0;
    const actualPlan = r.rows[0]?.plan || 'basic';
    return { inTrial, trialEndsAt: trialEndsAt?.toISOString() || null, daysLeft, actualPlan };
  } catch { return { inTrial: false, trialEndsAt: null, daysLeft: 0, actualPlan: 'basic' }; }
}

// Returns { key: 'YYYY-MM-DD', start: Date, end: Date } for the current 30-day billing period.
// Period starts from store_plans.updated_at and rolls every 30 days.
async function currentPeriod(shop) {
  const THIRTY = 30 * 24 * 60 * 60 * 1000;
  let since = 0;
  if (dbPool) {
    try {
      const r = await dbPool.query('SELECT updated_at FROM store_plans WHERE shop=$1', [shop]);
      if (r.rows[0]?.updated_at) since = new Date(r.rows[0].updated_at).getTime();
    } catch {}
  }
  const now = Date.now();
  if (!since || since > now) since = now - THIRTY;
  const n = Math.floor((now - since) / THIRTY);
  const start = new Date(since + n * THIRTY);
  const end = new Date(since + (n + 1) * THIRTY);
  const key = start.toISOString().split('T')[0]; // YYYY-MM-DD — distinct from old YYYY-MM keys
  return { key, start, end };
}

async function getPushesThisMonth(shop) {
  if (!dbPool) return 0;
  try {
    const { key } = await currentPeriod(shop);
    const r = await dbPool.query('SELECT pushes FROM store_usage WHERE shop=$1 AND month=$2', [shop, key]);
    return r.rows[0]?.pushes || 0;
  } catch { return 0; }
}

async function incrementPushes(shop) {
  if (!dbPool) return;
  try {
    const { key } = await currentPeriod(shop);
    await dbPool.query(
      `INSERT INTO store_usage (shop, month, pushes) VALUES ($1, $2, 1)
       ON CONFLICT (shop, month) DO UPDATE SET pushes = store_usage.pushes + 1`,
      [shop, key]
    );
  } catch {}
}

async function countSchedsThisMonth(shop) {
  const { start } = await currentPeriod(shop);
  if (dbPool) {
    try {
      const r = await dbPool.query(
        `SELECT COUNT(*) FROM schedules WHERE data->>'shop'=$1 AND data->>'linkedTo' IS NULL AND data->>'createdAt'>=$2`,
        [shop, start.toISOString()]
      );
      return parseInt(r.rows[0].count, 10);
    } catch {}
  }
  const schedules = await readSchedules();
  return schedules.filter(s =>
    s.shop === shop && !s.linkedTo && new Date(s.createdAt) >= start
  ).length;
}

async function updateScheduleById(sched) {
  if (dbPool) {
    try {
      await dbPool.query('UPDATE schedules SET data=$1 WHERE id=$2', [sched, sched.id]);
      return;
    } catch (e) { console.error('[db] updateScheduleById:', e.message); }
  }
  const schedules = await readSchedules();
  const idx = schedules.findIndex(x => x.id === sched.id);
  if (idx >= 0) { schedules[idx] = sched; await writeSchedules(schedules); }
}

async function insertSchedule(sched) {
  if (dbPool) {
    try {
      await dbPool.query('INSERT INTO schedules (id, data) VALUES ($1, $2)', [sched.id, sched]);
      return true;
    } catch (e) { console.error('[db] insertSchedule:', e.message); return false; }
  }
  const schedules = await readSchedules();
  schedules.push(sched);
  return writeSchedules(schedules);
}

async function deleteScheduleById(id) {
  if (dbPool) {
    try {
      await dbPool.query('DELETE FROM schedules WHERE id=$1', [id]);
      return true;
    } catch (e) { console.error('[db] deleteScheduleById:', e.message); return false; }
  }
  const schedules = await readSchedules();
  return writeSchedules(schedules.filter(s => s.id !== id));
}

async function isFirstConnect(shop) {
  if (!dbPool) return false;
  try {
    const r = await dbPool.query(
      `INSERT INTO store_plans (shop, plan, updated_at)
       VALUES ($1, 'pending', NOW())
       ON CONFLICT (shop) DO NOTHING`,
      [shop]
    );
    return r.rowCount > 0;
  } catch { return false; }
}

async function sendWelcomeEmail(shop, storeName, storeEmail) {
  if (!RESEND_API_KEY || !storeEmail) return;
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Welcome to Lederly</title></head>
<body style="margin:0;padding:0;background:#eeecea;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:48px 20px 64px">
  <div style="text-align:center;margin-bottom:28px">
    <table style="margin:0 auto;border-collapse:collapse"><tr>
      <td style="padding-right:8px;vertical-align:middle"><div style="background:#1a5c38;border-radius:7px;width:28px;height:28px;text-align:center;line-height:28px"><span style="color:#fff;font-size:10px;font-weight:700;letter-spacing:.04em">L</span></div></td>
      <td style="vertical-align:middle"><span style="font-size:12px;font-weight:600;color:#4b5563;letter-spacing:.12em;text-transform:uppercase">Lederly</span></td>
    </tr></table>
  </div>
  <div style="background:#ffffff;border-radius:20px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.07),0 0 0 1px rgba(0,0,0,.05)">
    <div style="background:#1a5c38;height:5px"></div>
    <div style="padding:36px 40px 32px;text-align:center;border-bottom:1px solid #f3f3f1">
      <h1 style="margin:0 0 10px;font-size:22px;font-weight:700;color:#0e0e0c;letter-spacing:-.02em">Welcome to Lederly</h1>
      <p style="margin:0;font-size:14px;color:#6b7280;line-height:1.6">${storeName} is connected. Your <strong style="color:#1a5c38">7-day free trial</strong> is active — full features unlocked, no credit card required.</p>
    </div>
    <div style="padding:28px 40px">
      <p style="margin:0 0 20px;font-size:14px;color:#374151;line-height:1.7">Here's what you can do right now:</p>
      <table style="width:100%;border-collapse:collapse">
        <tr><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top;width:28px">✏️</td><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top"><strong>Inline editing</strong> — click any product cell to edit title, price, tags, or description directly</td></tr>
        <tr><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top">⚡</td><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top"><strong>Bulk actions</strong> — select multiple products and change prices, status, or tags at once</td></tr>
        <tr><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top">⏱️</td><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top"><strong>Scheduling</strong> — stage changes now, push them live at the perfect moment</td></tr>
        <tr><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top">↩️</td><td style="padding:8px 0;font-size:13px;color:#374151;vertical-align:top"><strong>Auto-revert</strong> — set changes to revert automatically when a sale ends</td></tr>
      </table>
      <div style="margin-top:28px;text-align:center">
        <a href="${APP_URL}/app" style="display:inline-block;background:#1a5c38;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 28px;border-radius:10px;letter-spacing:.01em">Open Lederly →</a>
      </div>
    </div>
    <div style="margin:0 40px;padding:20px 0;border-top:1px solid #f3f3f1">
      <p style="margin:0;font-size:12px;color:#9ca3af;line-height:1.7">Have a question or found a bug? Reply to this email — we read every message.<br>
      Sent by <a href="https://lederly.com" style="color:#1a5c38;text-decoration:none;font-weight:500">Lederly</a> · <a href="https://lederly.com/privacy" style="color:#9ca3af;text-decoration:none">Privacy</a></p>
    </div>
  </div>
</div>
</body></html>`;
  await sendEmail({ to: storeEmail, subject: `Welcome to Lederly — ${storeName} is connected`, html }).catch(() => {});
}

// OAuth state — persisted to DB when available, in-memory fallback
const oauthStates = new Map();
setInterval(() => { const n = Date.now(); for (const [k,v] of oauthStates) if (n > v.exp) oauthStates.delete(k); }, 60000).unref();

async function oauthStateSet(state, shop) {
  if (dbPool) {
    await dbPool.query(
      `INSERT INTO oauth_states (state, shop, expires_at) VALUES ($1, $2, NOW() + INTERVAL '10 minutes') ON CONFLICT (state) DO NOTHING`,
      [state, shop]
    );
  } else {
    oauthStates.set(state, { shop, exp: Date.now() + 600000 });
  }
}

async function oauthStateGet(state) {
  if (dbPool) {
    const r = await dbPool.query(
      `DELETE FROM oauth_states WHERE state=$1 AND expires_at > NOW() RETURNING shop`,
      [state]
    );
    return r.rows[0]?.shop || null;
  } else {
    const s = oauthStates.get(state);
    if (!s || Date.now() > s.exp) return null;
    oauthStates.delete(state);
    return s.shop;
  }
}

// One-time token store — token never travels in URL, only a short-lived opaque code does
const tokenStore = new Map();
setInterval(() => { const n = Date.now(); for (const [k,v] of tokenStore) if (n > v.exp) tokenStore.delete(k); }, 30000).unref();

// ── ANALYTICS ─────────────────────────────────────────────
const analytics = { stores: new Set(), counts: {}, start: Date.now() };
function track(event, shop, meta = {}) {
  analytics.counts[event] = (analytics.counts[event] || 0) + 1;
  if (shop) analytics.stores.add(shop);
  const entry = { ev: event, ...(shop ? { s: shop.replace(/\.myshopify\.com$/, '').slice(0, 30) } : {}), ...meta, t: new Date().toISOString() };
  console.log(`[ev] ${JSON.stringify(entry)}`);
  if (dbPool) {
    dbPool.query(
      'INSERT INTO analytics_events (event, shop, meta) VALUES ($1, $2, $3)',
      [event, shop || null, Object.keys(meta).length ? meta : null]
    ).catch(() => {});
  }
}

app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => { req.requestId = crypto.randomUUID(); res.setHeader('X-Request-Id', req.requestId); next(); });

// Allow OAuth callback through origin check
app.use((req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  const origin = req.headers.origin;
  if (!origin || !ALLOWED_ORIGINS.length || ALLOWED_ORIGINS.includes(origin)) return next();
  return res.status(403).json({ ok: false, error: 'Origin not allowed' });
});

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc:     ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc:   ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc:    ["'self'", "https://fonts.gstatic.com"],
      imgSrc:     ["'self'", "data:", "https:"],
      connectSrc: ["'self'"],
      objectSrc:  ["'none'"],
      baseUri:    ["'self'"],
      formAction: ["'self'"],
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'no-referrer' },
  hsts: IS_PROD ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false
}));

// ── SHOPIFY WEBHOOKS ──────────────────────────────────────
// Mandatory compliance webhooks (customers/data_request, customers/redact,
// shop/redact — configured in the Partner Dashboard) plus app/uninstalled
// (registered per-shop after OAuth). HMAC needs the raw body, so this route
// is registered before the JSON parser below.
function verifyWebhookHmac(req) {
  if (!SHOPIFY_CLIENT_SECRET) return false;
  const hmac   = String(req.get('X-Shopify-Hmac-Sha256') || '');
  const digest = crypto.createHmac('sha256', SHOPIFY_CLIENT_SECRET).update(req.body).digest('base64');
  try { return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(digest)); } catch { return false; }
}

async function purgeShopData(shop) {
  if (dbPool) {
    await dbPool.query(`DELETE FROM store_info  WHERE shop=$1`, [shop]).catch(() => {});
    await dbPool.query(`DELETE FROM store_plans WHERE shop=$1`, [shop]).catch(() => {});
    await dbPool.query(`DELETE FROM store_usage WHERE shop=$1`, [shop]).catch(() => {});
    await dbPool.query(`DELETE FROM schedules   WHERE data->>'shop'=$1`, [shop]).catch(() => {});
    await dbPool.query(`UPDATE analytics_events SET shop=NULL WHERE shop=$1`, [shop]).catch(() => {});
  } else {
    const schedules = await readSchedules().catch(() => []);
    await writeSchedules(schedules.filter(s => s.shop !== shop)).catch(() => {});
  }
}

app.post('/webhooks/*', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
  if (!verifyWebhookHmac(req)) return res.status(401).send('HMAC validation failed');
  const topic = String(req.get('X-Shopify-Topic') || '');
  let shop = '';
  try { shop = cleanShop(String(req.get('X-Shopify-Shop-Domain') || '')); } catch {}
  res.status(200).send('OK'); // ack immediately — Shopify retries on non-200
  try {
    switch (topic) {
      case 'app/uninstalled': {
        if (!shop) break;
        track('uninstall', shop);
        // Token is revoked on uninstall — pending schedules would only fail
        const schedules = await readSchedules();
        for (const s of schedules) {
          if (s.shop === shop && s.status === 'pending') { s.status = 'cancelled'; await updateScheduleById(s); }
        }
        break;
      }
      case 'app_subscriptions/cancelled': {
        if (!shop || !dbPool) break;
        const body = JSON.parse(req.body.toString());
        const chargeId = body?.app_subscription?.admin_graphql_api_id || body?.admin_graphql_api_id || null;
        await dbPool.query(
          `UPDATE store_plans SET plan='basic', shopify_charge_id=NULL, updated_at=NOW()
           WHERE shop=$1 AND (shopify_charge_id=$2 OR $2 IS NULL)`,
          [shop, chargeId]
        ).catch(e => console.error('[webhook] subscription cancel update:', e.message));
        track('billing_cancelled', shop, { chargeId });
        console.log('[webhook] subscription cancelled for', shop);
        break;
      }
      case 'shop/redact':
        if (shop) { track('shop_redact', null); await purgeShopData(shop); }
        break;
      case 'customers/data_request':
      case 'customers/redact':
        // No customer data is ever stored — nothing to return or erase
        break;
    }
  } catch (e) { console.error('[webhook]', topic, e.message); }
});

app.use((req, res, next) => {
  const limit = req.path === '/api/schedule/create' ? '10mb' : '512kb';
  express.json({ limit, strict: true })(req, res, next);
});
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: 0,
  setHeaders(res, filePath) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Never cache JS/HTML — always serve fresh
    if (filePath.endsWith('.js') || filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    } else {
      res.setHeader('Cache-Control', IS_PROD ? 'public, max-age=3600' : 'no-store');
    }
  }
}));

// ── RATE LIMITING ─────────────────────────────────────────
const buckets = new Map();
function rateLimit({ windowMs, max, keyFn }) {
  return (req, res, next) => {
    const now = Date.now(), key = keyFn(req);
    const b = buckets.get(key) || { count: 0, resetAt: now + windowMs };
    if (now > b.resetAt) { b.count = 0; b.resetAt = now + windowMs; }
    b.count++; buckets.set(key, b);
    if (b.count > max) return res.status(429).json({ ok: false, error: 'Too many requests.' });
    next();
  };
}
setInterval(() => { const n = Date.now(); for (const [k,v] of buckets) if (n > v.resetAt) buckets.delete(k); }, 60000).unref();

const byIpShop     = req => `${req.ip}:${req.headers['x-shopify-shop']||'?'}`;
const apiLimiter     = rateLimit({ windowMs: 60000,  max: 600, keyFn: byIpShop });
const writeLimiter   = rateLimit({ windowMs: 60000,  max: 600, keyFn: req => byIpShop(req)+':w' });
const authLimiter    = rateLimit({ windowMs: 60000,  max: 20,  keyFn: req => req.ip });
const contactLimiter  = rateLimit({ windowMs: 900000,  max: 5,  keyFn: req => req.ip });
const feedbackLimiter = rateLimit({ windowMs: 3600000, max: 10, keyFn: req => req.ip });
const waitlistLimiter = rateLimit({ windowMs: 3600000, max: 3,  keyFn: req => req.ip });
const trackLimiter    = rateLimit({ windowMs: 60000,   max: 60, keyFn: req => req.ip });

const TRACK_ALLOWED = new Set([
  'page_view','cta_click','pricing_view','demo_start',
  'tour_complete','tour_skip','bulk_action','export_csv','csv_import','disconnect',
  'beta_source','app_open','save_attempt',
]);

// ── HELPERS ───────────────────────────────────────────────
function safeErr(err) {
  if (!IS_PROD) return err.message || 'Request failed';
  const m = String(err.message || 'Request failed');
  if (/token|secret|password|auth/i.test(m)) return 'Authentication failed';
  return m.slice(0, 180);
}

function cleanShop(s) {
  if (!s) throw new Error('Missing shop domain');
  const n = String(s).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(n)) throw new Error('Invalid shop domain');
  return n;
}

function getSession(req) {
  const shop  = cleanShop(req.headers['x-shopify-shop']);
  const token = String(req.headers['x-shopify-token'] || '').trim();
  if (!token || token.length < 20 || token.length > 256 || /\s/.test(token)) throw new Error('Invalid token');
  return { shop, token };
}

function safeProductInput(p = {}) {
  const allowed = new Set(['title','status','vendor','tags','bodyHtml']);
  const clean = {};
  for (const [k, v] of Object.entries(p)) {
    if (!allowed.has(k)) continue; // skip seo/altText — handled separately
    if (k === 'status' && !['ACTIVE','DRAFT','ARCHIVED'].includes(String(v).toUpperCase())) throw new Error('Invalid status');
    if (k === 'tags' && !Array.isArray(v)) throw new Error('Tags must be array');
    // Shopify API 2024-01+: bodyHtml was renamed to descriptionHtml on ProductInput
    if (k === 'bodyHtml') { clean['descriptionHtml'] = String(v || '').slice(0, 100000); continue; }
    clean[k] = k === 'status' ? String(v).toUpperCase() : v;
  }
  return clean;
}
function safeSeo(seo = {}) {
  if (!seo || typeof seo !== 'object') return null;
  const clean = {};
  if (seo.title       !== undefined) clean.title       = String(seo.title       || '').slice(0, 320);
  if (seo.description !== undefined) clean.description = String(seo.description || '').slice(0, 5000);
  return Object.keys(clean).length ? clean : null;
}

function gid(v, type) {
  if (typeof v !== 'string' || !v.startsWith(`gid://shopify/${type}/`)) throw new Error(`Invalid ${type} GID`);
  return v;
}

function money(v, name) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 999999) throw new Error(`Invalid ${name}`);
  return n.toFixed(2);
}

function safeMetafields(mf = []) {
  if (!Array.isArray(mf) || mf.length > 50) throw new Error('Invalid metafields');
  return mf.map(m => {
    const ownerId   = String(m.ownerId || '');
    const namespace = String(m.namespace || '').trim();
    const key       = String(m.key || '').trim();
    const type      = String(m.type || '').trim();
    let   value     = String(m.value ?? '');
    if (!ownerId.match(/^gid:\/\/shopify\/(Product|ProductVariant)\//)) throw new Error('Invalid metafield owner');
    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(namespace)) throw new Error('Invalid namespace');
    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(key))       throw new Error('Invalid key');
    if (!/^[a-zA-Z0-9_.-]{2,80}$/.test(type))     throw new Error('Invalid type');
    if (value.length > 5000)                        throw new Error('Value too long');
    // Validate JSON type values early with a clear error
    if (type === 'json' && value) {
      try { JSON.parse(value); } catch { throw new Error(`Invalid JSON for metafield ${namespace}.${key}`); }
    }
    // Normalize date_time to ISO 8601 UTC (Shopify requires it)
    if (type === 'date_time' && value) {
      const d = new Date(value);
      if (!isNaN(d.getTime())) value = d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    }
    return { ownerId, namespace, key, type, value };
  })
  .filter(m => m.value !== ''); // skip blank values — Shopify rejects them and they mean "no change"
}

async function gql({ shop, token }, query, variables = {}, _retry = 0) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), SHOPIFY_TIMEOUT_MS);
  try {
    const r = await fetch(`https://${shop}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token, 'User-Agent': 'Lederly/1.0' },
      body: JSON.stringify({ query, variables })
    });
    // HTTP 429 — wait Retry-After then retry (max 4 attempts)
    if (r.status === 429 && _retry < 4) {
      const wait = parseFloat(r.headers.get('Retry-After') || '2') * 1000;
      await new Promise(res => setTimeout(res, wait));
      return gql({ shop, token }, query, variables, _retry + 1);
    }
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
    // GraphQL THROTTLED — backoff and retry
    if (Array.isArray(json.errors) && json.errors.some(e => e.extensions?.code === 'THROTTLED') && _retry < 4) {
      await new Promise(res => setTimeout(res, (1 + _retry) * 1000));
      return gql({ shop, token }, query, variables, _retry + 1);
    }
    if (!r.ok || json.errors) {
      const errMsg = Array.isArray(json.errors) ? json.errors[0]?.message : (typeof json.errors === 'string' ? json.errors : null);
      throw new Error((errMsg || json.raw || `API ${r.status}`).slice(0, 300));
    }
    return json.data;
  } finally { clearTimeout(t); }
}

// ── SCHEDULE HELPERS ─────────────────────────────────────
function schedKey() {
  if (!SCHED_SECRET) throw new Error('SCHED_SECRET not set. Add it to environment variables to enable scheduling.');
  return crypto.createHash('sha256').update(SCHED_SECRET).digest();
}
function encryptToken(token) {
  const iv = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-cbc', schedKey(), iv);
  const enc = Buffer.concat([c.update(token, 'utf8'), c.final()]);
  return iv.toString('hex') + ':' + enc.toString('hex');
}
function decryptToken(enc) {
  try {
    const [ivHex, encHex] = enc.split(':');
    const d = crypto.createDecipheriv('aes-256-cbc', schedKey(), Buffer.from(ivHex, 'hex'));
    return Buffer.concat([d.update(Buffer.from(encHex, 'hex')), d.final()]).toString('utf8');
  } catch { return null; }
}
async function readSchedules() {
  if (dbPool) {
    try {
      const r = await dbPool.query('SELECT data FROM schedules ORDER BY created_at ASC');
      return r.rows.map(row => row.data);
    } catch (e) { console.error('[db] readSchedules:', e.message); return []; }
  }
  try { return JSON.parse(fs.readFileSync(SCHED_FILE, 'utf8')); } catch { return []; }
}
async function writeSchedules(arr) {
  if (dbPool) {
    const client = await dbPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM schedules');
      for (const s of arr) {
        await client.query('INSERT INTO schedules (id, data) VALUES ($1, $2)', [s.id, s]);
      }
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      console.error('[db] writeSchedules:', e.message);
      return false;
    } finally { client.release(); }
  }
  try {
    const dir = path.dirname(SCHED_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(SCHED_FILE, JSON.stringify(arr));
    return true;
  } catch (e) { console.error('[scheduler] write error:', e.message); return false; }
}
function schedFileStatus() {
  if (dbPool) return 'postgres';
  try { fs.accessSync(path.dirname(SCHED_FILE), fs.constants.W_OK); return 'writable'; } catch { return 'NOT writable'; }
}

async function pruneSchedules() {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const schedules = await readSchedules();
  const before = schedules.length;
  const keep = schedules.filter(s =>
    s.status === 'pending' ||
    (s.executedAt || s.scheduledFor) > cutoff
  );
  if (keep.length < before) {
    await writeSchedules(keep);
    console.log(`[scheduler] pruned ${before - keep.length} old schedule(s)`);
  }
}

async function recoverStuckSchedules() {
  const schedules = await readSchedules();
  let changed = false;
  for (const s of schedules) {
    if (s.status === 'running') {
      s.status = 'failed';
      s.error = 'Interrupted by server restart. Please retry.';
      changed = true;
      console.log(`[scheduler] recovered stuck schedule: ${s.id}`);
    }
  }
  if (changed) await writeSchedules(schedules);
}

function fmtStatus(v) {
  return { ACTIVE: 'Active', DRAFT: 'Draft', ARCHIVED: 'Archived' }[v] || v || '—';
}
function fmtPrice(v) {
  if (v === null || v === undefined || v === '') return '—';
  const n = parseFloat(v);
  return isNaN(n) ? String(v) : n.toFixed(2);
}
function fmtTags(v) {
  if (!v) return '—';
  return Array.isArray(v) ? (v.length ? v.join(', ') : '—') : String(v);
}
function fmtField(field, v) {
  if (field === 'status') return fmtStatus(v);
  if (field === 'price' || field === 'compareAtPrice') return fmtPrice(v);
  if (field === 'tags') return fmtTags(v);
  if (field === 'bodyHtml') {
    if (!v) return '—';
    const stripped = String(v).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return stripped.length > 120 ? stripped.slice(0, 120) + '…' : (stripped || '—');
  }
  if (v === null || v === undefined || v === '') return '—';
  return String(v);
}

function tagsCount(v) {
  if (!v || v === '—') return 0;
  if (Array.isArray(v)) return v.filter(Boolean).length;
  return String(v).split(',').map(t => t.trim()).filter(Boolean).length;
}
function afterColor(field, beforeVal, afterVal) {
  if (field === 'tags') return tagsCount(afterVal) < tagsCount(beforeVal) ? '#dc2626' : '#1a5c38';
  const empty = afterVal === null || afterVal === undefined || afterVal === '' || String(afterVal) === '—';
  return empty ? '#dc2626' : '#1a5c38';
}

function schedRecapToken(id) {
  if (!SCHED_SECRET) return null;
  return crypto.createHmac('sha256', SCHED_SECRET).update(String(id)).digest('hex').slice(0, 32);
}

function buildChangesCSV(changes) {
  const FL = { status:'Status',vendor:'Vendor',title:'Title',tags:'Tags',productType:'Type',price:'Price',compareAtPrice:'Compare at',bodyHtml:'Description' };
  const esc = v => '"' + String(v ?? '').replace(/"/g,'""') + '"';
  const rows = [['Product','Field','Before','After'].map(esc).join(',')];
  for (const c of (changes || [])) {
    const name = c.productTitle || c.productId.split('/').pop();
    Object.entries(c.product || {}).forEach(([f, nv]) => {
      rows.push([name, FL[f]||f, fmtField(f,c.before?.[f]), fmtField(f,nv)].map(esc).join(','));
    });
    Object.entries(c.variants || {}).forEach(([vid, v]) => {
      const vb = c.variantsBefore?.[vid];
      const sfx = vb?.title && vb.title !== 'Default Title' ? ` · ${vb.title}` : '';
      if (v.price !== undefined) rows.push([name,`Price${sfx}`,fmtPrice(vb?.price),fmtPrice(v.price)].map(esc).join(','));
      if (v.compareAtPrice !== undefined) rows.push([name,`Compare at${sfx}`,fmtPrice(vb?.compareAtPrice),fmtPrice(v.compareAtPrice)].map(esc).join(','));
    });
    const mfc = (c.metafields||[]).length;
    if (mfc) rows.push([name,'Metafields','',`${mfc} field${mfc!==1?'s':''} updated`].map(esc).join(','));
  }
  return rows.join('\n');
}

function buildEmailHtml(sched, success, linkedRevert = null) {
  const tz = sched.timezone || NOTIFY_TZ;
  const dt = new Date(sched.executedAt || sched.scheduledFor)
    .toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: tz });
  const n = (sched.changes || []).length;

  const FIELD_LABELS = { status: 'Status', vendor: 'Vendor', title: 'Title', tags: 'Tags', productType: 'Type', price: 'Price', compareAtPrice: 'Compare at', bodyHtml: 'Description' };

  const shareEncText = encodeURIComponent("I've been using Lederly to bulk edit my Shopify products — saves me hours. Free to try:");
  const shareEncUrl  = encodeURIComponent('https://lederly.com');

  const recapToken = schedRecapToken(sched.id);
  const visibleChanges = (sched.changes || []).slice(0, 10);
  const hiddenCount = n - visibleChanges.length;

  const productBlocks = visibleChanges.map(c => {
    const prodTitle = c.productTitle || c.productId.split('/').pop();
    const imgUrl    = c.productImage || '';
    const rows = [];

    // Product-level field changes with before/after
    Object.entries(c.product || {}).forEach(([field, newVal]) => {
      const label  = FIELD_LABELS[field] || field;
      const before = fmtField(field, c.before?.[field]);

      let afterHtml;
      if (field === 'tags') {
        const toArr = v => Array.isArray(v) ? v : (v ? String(v).split(',').map(t=>t.trim()).filter(Boolean) : []);
        const bTags = toArr(c.before?.[field]);
        const aTags = toArr(newVal);
        const kept    = aTags.filter(t =>  bTags.includes(t));
        const removed = bTags.filter(t => !aTags.includes(t));
        const added   = aTags.filter(t => !bTags.includes(t));
        const addedPill = t =>
          `<span style="display:inline-block;background:#dcfce7;color:#15803d;border:1px solid #86efac;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:600;white-space:nowrap;margin:1px 2px 1px 0">${t}</span>`;
        const removedPill = t =>
          `<span style="display:inline-block;background:#fef2f2;color:#dc2626;border:1px solid #fecaca;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:600;white-space:nowrap;margin:1px 2px 1px 0;text-decoration:line-through">${t}</span>`;
        const plainTag = t =>
          `<span style="font-size:13px;color:#6b7280;margin:0 4px 0 0">${t}</span>`;
        const parts = [
          ...kept.map(t    => plainTag(t)),
          ...removed.map(t => removedPill(t)),
          ...added.map(t   => addedPill(t)),
        ];
        afterHtml = parts.join('') || '—';
      } else {
        const color = afterColor(field, c.before?.[field], newVal);
        afterHtml = `<span style="color:${color};font-weight:600">${fmtField(field, newVal)}</span>`;
      }

      rows.push(`
        <tr>
          <td style="padding:5px 12px 5px 0;width:28%;font-size:11px;color:#9ca3af;text-transform:uppercase;letter-spacing:.05em;font-weight:600;vertical-align:top;word-break:break-word">${label}</td>
          <td style="padding:5px 12px 5px 0;width:31%;font-size:13px;color:#9ca3af;text-decoration:line-through;vertical-align:top;word-break:break-word">${before}</td>
          <td style="padding:5px 10px 5px 0;width:6%;font-size:13px;color:#9ca3af;vertical-align:top">→</td>
          <td style="padding:5px 0;width:35%;font-size:13px;vertical-align:top;word-break:break-word">${afterHtml}</td>
        </tr>`);
    });

    // Variant price changes
    Object.entries(c.variants || {}).forEach(([varId, v]) => {
      const vb = c.variantsBefore?.[varId];
      const varLabel = vb?.title && vb.title !== 'Default Title' ? vb.title : null;
      const prefixStyle = `padding:5px 12px 5px 0;width:28%;font-size:11px;color:#9ca3af;text-transform:uppercase;letter-spacing:.05em;font-weight:600;vertical-align:top;word-break:break-word`;
      if (v.price !== undefined) {
        rows.push(`
          <tr>
            <td style="${prefixStyle}">${varLabel ? `Price · ${varLabel}` : 'Price'}</td>
            <td style="padding:5px 12px 5px 0;width:31%;font-size:13px;color:#9ca3af;text-decoration:line-through;vertical-align:top">${fmtPrice(vb?.price)}</td>
            <td style="padding:5px 10px 5px 0;width:6%;font-size:13px;color:#9ca3af;vertical-align:top">→</td>
            <td style="padding:5px 0;width:35%;font-size:13px;font-weight:600;color:#1a5c38;vertical-align:top">${fmtPrice(v.price)}</td>
          </tr>`);
      }
      if (v.compareAtPrice !== undefined) {
        rows.push(`
          <tr>
            <td style="${prefixStyle}">${varLabel ? `Compare · ${varLabel}` : 'Compare at'}</td>
            <td style="padding:5px 12px 5px 0;width:31%;font-size:13px;color:#9ca3af;text-decoration:line-through;vertical-align:top">${fmtPrice(vb?.compareAtPrice)}</td>
            <td style="padding:5px 10px 5px 0;width:6%;font-size:13px;color:#9ca3af;vertical-align:top">→</td>
            <td style="padding:5px 0;width:35%;font-size:13px;font-weight:600;color:#1a5c38;vertical-align:top">${fmtPrice(v.compareAtPrice)}</td>
          </tr>`);
      }
    });

    // Metafields — individual chips per changed field
    const mfList = (c.metafields || []).filter(m => m.namespace && m.key);
    if (mfList.length) {
      const chips = mfList.map(m => {
        const label = `${m.namespace}.${m.key}`;
        const isEmpty = m.value === '' || m.value === null || m.value === undefined;
        return isEmpty
          ? `<span style="display:inline-block;background:#fef2f2;color:#dc2626;border:1px solid #fecaca;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:600;white-space:nowrap;margin:1px 2px 1px 0;text-decoration:line-through">${label}</span>`
          : `<span style="display:inline-block;background:#dcfce7;color:#15803d;border:1px solid #86efac;border-radius:4px;padding:1px 7px;font-size:11px;font-weight:600;white-space:nowrap;margin:1px 2px 1px 0">${label}</span>`;
      }).join('');
      rows.push(`
        <tr>
          <td style="padding:5px 12px 5px 0;width:28%;font-size:11px;color:#9ca3af;text-transform:uppercase;letter-spacing:.05em;font-weight:600;vertical-align:top">Metafields</td>
          <td style="padding:5px 12px 5px 0;width:31%;font-size:13px;color:#9ca3af;text-decoration:line-through;vertical-align:top">—</td>
          <td style="padding:5px 10px 5px 0;width:6%;font-size:13px;color:#9ca3af;vertical-align:top">→</td>
          <td style="padding:5px 0;width:35%;vertical-align:top">${chips}</td>
        </tr>`);
    }

    const innerTable = rows.length
      ? `<table style="width:100%;table-layout:fixed;border-collapse:collapse;margin-top:8px">${rows.join('')}</table>`
      : `<div style="font-size:13px;color:#9ca3af;margin-top:6px">—</div>`;

    const imgBlock = imgUrl
      ? `<img src="${imgUrl.replace(/"/g,'&quot;')}" width="44" height="44" alt="" style="width:44px;height:44px;border-radius:8px;object-fit:cover;border:1px solid #f0f0ec;flex-shrink:0"/>`
      : `<div style="width:44px;height:44px;border-radius:8px;background:#f0f0ec;flex-shrink:0"></div>`;

    return `
      <div style="padding:18px 0;border-bottom:1px solid #f0f0ec">
        <table style="border-collapse:collapse;width:100%"><tr>
          <td style="vertical-align:top;padding-right:14px;width:44px">${imgBlock}</td>
          <td style="vertical-align:top">
            <div style="font-size:14px;font-weight:600;color:#0e0e0c;letter-spacing:-.01em;margin-bottom:2px">${prodTitle}</div>
            ${innerTable}
          </td>
        </tr></table>
      </div>`;
  }).join('');

  const isRevert = (sched.label || '').startsWith('↩');

  const revertBanner = (linkedRevert && success && !isRevert) ? (() => {
    const revertDt = new Date(linkedRevert.scheduledFor)
      .toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: tz });
    return `
    <div style="margin:24px 40px 0;background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:18px 20px">
      <table style="border-collapse:collapse;width:100%"><tr>
        <td style="vertical-align:top;width:32px;padding-right:12px;font-size:20px;line-height:1">⏰</td>
        <td style="vertical-align:top">
          <div style="font-size:13px;font-weight:700;color:#92400e;margin-bottom:5px">Revert scheduled for ${revertDt}</div>
          <div style="font-size:13px;color:#78350f;line-height:1.6">
            Your changes will be automatically reverted at that time.
            If you want to keep them permanently, cancel the revert from Lederly.
          </div>
          <div style="margin-top:12px">
            <a href="${APP_URL}/app?openSchedules=1" style="display:inline-block;background:#1a5c38;color:#ffffff;text-decoration:none;font-size:12px;font-weight:600;padding:8px 16px;border-radius:8px;letter-spacing:.01em">Open Lederly to cancel revert →</a>
          </div>
        </td>
      </tr></table>
    </div>`;
  })() : '';
  const cardColor = success ? (isRevert ? '#1e40af' : '#1a5c38') : '#991b1b';
  const badgeBg   = success ? (isRevert ? '#eff6ff' : '#f0fdf4') : '#fef2f2';
  const badgeBdr  = success ? (isRevert ? '#bfdbfe' : '#bbf7d0') : '#fecaca';
  const badgeTxt  = success ? (isRevert ? '#1d4ed8' : '#166534') : '#dc2626';
  const icon      = success ? (isRevert ? '↩' : '✓') : '✕';
  const headline  = success ? (isRevert ? 'Revert applied' : 'Changes applied') : 'Schedule failed';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Lederly notification</title>
</head>
<body style="margin:0;padding:0;background:#eeecea;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased">
<div style="max-width:580px;margin:0 auto;padding:48px 20px 64px">

  <!-- Wordmark -->
  <div style="text-align:center;margin-bottom:28px">
    <table style="margin:0 auto;border-collapse:collapse"><tr>
      <td style="padding-right:8px;vertical-align:middle">
        <div style="background:#1a5c38;border-radius:7px;width:28px;height:28px;text-align:center;line-height:28px">
          <span style="color:#fff;font-size:10px;font-weight:700;letter-spacing:.04em">L</span>
        </div>
      </td>
      <td style="vertical-align:middle">
        <span style="font-size:12px;font-weight:600;color:#4b5563;letter-spacing:.12em;text-transform:uppercase">Lederly</span>
      </td>
    </tr></table>
  </div>

  <!-- Card -->
  <div style="background:#ffffff;border-radius:20px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.07),0 0 0 1px rgba(0,0,0,.05)">

    <!-- Colour top bar -->
    <div style="background:${cardColor};height:5px"></div>

    <!-- Hero -->
    <div style="padding:36px 40px 28px;text-align:center;border-bottom:1px solid #f3f3f1">
      <div style="display:inline-block;background:${badgeBg};border:1px solid ${badgeBdr};border-radius:50%;width:52px;height:52px;line-height:52px;text-align:center;margin-bottom:16px">
        <span style="font-size:20px;color:${badgeTxt}">${icon}</span>
      </div>
      <h1 style="margin:0 0 10px;font-size:22px;font-weight:700;color:#0e0e0c;letter-spacing:-.02em">${headline}</h1>
      <div style="margin:0 0 8px"><span style="display:inline-block;background:${badgeBg};border:1.5px solid ${badgeBdr};border-radius:20px;padding:4px 14px;font-size:13px;font-weight:600;color:${badgeTxt};letter-spacing:-.01em">${sched.label}</span></div>
      <p style="margin:0;font-size:13px;color:#9ca3af">${dt} &nbsp;·&nbsp; ${sched.shop}</p>
    </div>

    ${!success ? `
    <div style="margin:24px 40px 0;background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:14px 16px">
      <div style="font-size:12px;font-weight:700;color:#dc2626;text-transform:uppercase;letter-spacing:.06em;margin-bottom:4px">Error</div>
      <div style="font-size:13px;color:#b91c1c">${sched.error || 'Unknown error'}</div>
    </div>` : ''}

    ${revertBanner}

    <!-- Products -->
    <div style="padding:4px 40px 8px">
      <div style="font-size:11px;font-weight:700;color:#9ca3af;text-transform:uppercase;letter-spacing:.08em;padding:20px 0 4px">
        ${n} product${n !== 1 ? 's' : ''} updated
      </div>
      ${productBlocks || `<div style="padding:16px 0;font-size:13px;color:#9ca3af">No product details available.</div>`}
      ${hiddenCount > 0 ? `
      <div style="padding:14px 0 6px;border-top:1px solid #f0f0ec;text-align:center">
        <span style="font-size:13px;color:#9ca3af">+${hiddenCount} more product${hiddenCount !== 1 ? 's' : ''} not shown in this email</span>
        ${recapToken ? `&nbsp;&nbsp;<a href="${APP_URL}/api/schedule/recap/${sched.id}?token=${recapToken}" style="color:#1a5c38;font-size:13px;font-weight:600;text-decoration:none">View all →</a>` : ''}
      </div>` : ''}
      ${recapToken && n > 0 ? `
      <div style="padding:8px 0 12px${hiddenCount === 0 ? ';margin-top:8px;border-top:1px solid #f0f0ec' : ''}">
        <a href="${APP_URL}/api/schedule/recap/${sched.id}/csv?token=${recapToken}" style="display:inline-block;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;text-decoration:none;font-size:12px;font-weight:600;padding:7px 14px;border-radius:8px">↓ Download CSV</a>
      </div>` : ''}
    </div>

    <!-- Feedback + share -->
    <div style="margin:8px 40px 0;background:#f9f9f7;border-radius:12px;padding:20px 24px">
      <div style="text-align:center;margin-bottom:16px;padding-bottom:16px;border-bottom:1px solid #e9e7e2">
        <p style="margin:0 0 10px;font-size:13px;color:#6b7280;line-height:1.5">Enjoying Lederly? It takes 1 minute and helps us build better features.</p>
        <a href="https://tally.so/r/D4abPX" style="display:inline-block;background:#1a5c38;color:#ffffff;text-decoration:none;font-size:12px;font-weight:600;padding:8px 18px;border-radius:8px;letter-spacing:.01em">Share feedback 🤩</a>
      </div>
      <p style="margin:0 0 12px;font-size:13px;color:#6b7280;line-height:1.5;text-align:center">Know a Shopify merchant who'd save time with Lederly?</p>
      <table style="margin:0 auto;border-collapse:collapse"><tr>
        <td style="padding:0 4px"><a href="https://wa.me/?text=${shareEncText}%20${shareEncUrl}" style="display:inline-block;background:#25D366;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 13px;border-radius:8px">WhatsApp</a></td>
        <td style="padding:0 4px"><a href="https://twitter.com/intent/tweet?text=${shareEncText}&url=${shareEncUrl}" style="display:inline-block;background:#000;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 13px;border-radius:8px">𝕏 Twitter</a></td>
        <td style="padding:0 4px"><a href="https://www.linkedin.com/sharing/share-offsite/?url=${shareEncUrl}" style="display:inline-block;background:#0A66C2;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 13px;border-radius:8px">LinkedIn</a></td>
        <td style="padding:0 4px"><a href="https://t.me/share/url?url=${shareEncUrl}&text=${shareEncText}" style="display:inline-block;background:#2AABEE;color:#fff;text-decoration:none;font-size:12px;font-weight:700;padding:8px 13px;border-radius:8px">Telegram</a></td>
      </tr></table>
    </div>

    <!-- Footer -->
    <div style="margin:8px 40px 0;padding:20px 0;border-top:1px solid #f3f3f1">
      <p style="margin:0;font-size:12px;color:#9ca3af;line-height:1.7">
        Sent by <a href="https://lederly.com" style="color:#1a5c38;text-decoration:none;font-weight:500">Lederly</a> — bulk product editing for Shopify.<br>
        You received this because you enabled email notifications for this scheduled update.
      </p>
    </div>

    <!-- Bottom bar -->
    <div style="background:#f9f9f7;border-top:1px solid #efefed;padding:14px 40px">
      <table style="width:100%;border-collapse:collapse"><tr>
        <td style="font-size:11px;color:#b0b0a8">© 2026 Lederly</td>
        <td style="text-align:right;font-size:11px">
          <a href="https://lederly.com/privacy" style="color:#b0b0a8;text-decoration:none">Privacy</a>
          &nbsp;·&nbsp;
          <a href="https://lederly.com/terms" style="color:#b0b0a8;text-decoration:none">Terms</a>
        </td>
      </tr></table>
    </div>

  </div>
</div>
</body></html>`;
}

async function sendEmail({ to, subject, html, attachments = [] }) {
  if (!RESEND_API_KEY) { console.error('[notify] RESEND_API_KEY not set'); return { ok: false, error: 'RESEND_API_KEY not set' }; }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${RESEND_API_KEY}` },
    body: JSON.stringify({ from: `Lederly <${NOTIFY_FROM}>`, to: [to], subject, html, ...(attachments.length ? { attachments } : {}) }),
  });
  const body = await r.text();
  if (!r.ok) { console.error('[notify] resend error:', body); return { ok: false, error: `Resend error (${r.status}): ${body}` }; }
  return { ok: true };
}

async function sendNotification(sched, success, linkedRevert = null) {
  if (!RESEND_API_KEY || !sched.notifyEmail) return;
  const isRevert = !!sched.linkedTo;
  const baseLabel = isRevert ? sched.label.replace(/^↩\s*/, '') : sched.label;
  const subject = success
    ? (isRevert ? `↩ Auto-revert applied: ${baseLabel}` : `✅ Schedule executed: ${sched.label}`)
    : (isRevert ? `❌ Auto-revert failed: ${baseLabel}` : `❌ Schedule failed: ${sched.label}`);
  const attachments = [];
  if ((sched.changes || []).length > 0) {
    const csv = buildChangesCSV(sched.changes);
    const label = (sched.label || sched.id).slice(0, 40).replace(/[^a-z0-9]/gi, '-');
    attachments.push({ filename: `lederly-${label}.csv`, content: Buffer.from(csv, 'utf-8').toString('base64') });
  }
  const result = await sendEmail({ to: sched.notifyEmail, subject, html: buildEmailHtml(sched, success, linkedRevert), attachments });
  if (!result.ok) console.error('[notify] failed to send:', result.error);
}

// Extracted save logic shared by /api/save-product and the schedule executor
async function execSaveProduct(session, { productId, product = {}, variants = [], metafields = [] }) {
  const results = [];
  if (productId && product && Object.keys(product).length) {
    gid(productId, 'Product');
    const input = { id: productId, ...safeProductInput(product) };
    const seo = safeSeo(product.seo);
    if (seo) input.seo = seo;
    if (product.altText !== undefined && product.imageId) {
      input.images = [{ id: String(product.imageId), altText: String(product.altText || '').slice(0, 512) }];
    }
    if (Object.keys(input).length > 1) {
      const d = await gql(session, `
        mutation ProductUpdate($input: ProductInput!) {
          productUpdate(input:$input) { product { id } userErrors { field message } }
        }`, { input });
      const errs = d.productUpdate.userErrors;
      if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
      results.push({ type: 'product', id: productId });
    }
  }
  if (Array.isArray(variants) && variants.length) {
    if (variants.length > 100) throw new Error('Too many variants');
    const byProduct = {};
    for (const v of variants) {
      gid(v.id, 'ProductVariant');
      if (!byProduct[productId]) byProduct[productId] = [];
      const inp = { id: v.id };
      if (v.price          !== undefined) inp.price          = money(v.price, 'price');
      if (v.compareAtPrice !== undefined) inp.compareAtPrice = money(v.compareAtPrice, 'compareAtPrice');
      if (v.sku            !== undefined) inp.inventoryItem  = { sku: String(v.sku || '').slice(0, 255) };
      if (v.barcode        !== undefined) inp.barcode        = String(v.barcode || '').slice(0, 255);
      byProduct[productId].push(inp);
    }
    for (const [pid, variantInputs] of Object.entries(byProduct)) {
      const d = await gql(session, `
        mutation VariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            productVariants { id } userErrors { field message }
          }
        }`, { productId: pid, variants: variantInputs });
      const errs = d.productVariantsBulkUpdate.userErrors;
      if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
      results.push({ type: 'variants', count: variantInputs.length });
    }
  }
  const cleanMf = safeMetafields(metafields);
  if (cleanMf.length) {
    const d = await gql(session, `
      mutation MetafieldsSet($metafields:[MetafieldsSetInput!]!) {
        metafieldsSet(metafields:$metafields) { metafields { id } userErrors { field message code } }
      }`, { metafields: cleanMf });
    const errs = d.metafieldsSet.userErrors;
    if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
    results.push({ type: 'metafields', count: cleanMf.length });
  }
  return results;
}

async function executeSchedule(sched, schedules) {
  sched.status = 'running';
  await updateScheduleById(sched);
  try {
    const token = decryptToken(sched.encToken);
    if (!token) throw new Error('Could not decrypt token — was SCHED_SECRET changed?');
    const session = { shop: sched.shop, token };
    const changes = sched.changes;
    const prodErrors = [];

    // Phase 1: batch ALL metafields from every product into a few large calls.
    // metafieldsSet accepts up to 250 items with mixed ownerIds — this turns
    // N per-product calls into 2-3 total calls, the biggest speedup for mixed updates.
    const allMf = [];
    for (const c of changes) {
      try {
        const perProd = safeMetafields((c.metafields || []).map(({ _idx, ...rest }) => rest));
        allMf.push(...perProd);
      } catch (e) {
        prodErrors.push(`metafields ${c.productId}: ${safeErr(e)}`);
      }
    }
    if (allMf.length) {
      const MF_CHUNK = 200;
      for (let i = 0; i < allMf.length; i += MF_CHUNK) {
        try {
          const d = await gql(session, `
            mutation MetafieldsSet($metafields:[MetafieldsSetInput!]!) {
              metafieldsSet(metafields:$metafields) { metafields { id } userErrors { field message code } }
            }`, { metafields: allMf.slice(i, i + MF_CHUNK) });
          const errs = d.metafieldsSet.userErrors;
          // Push one entry per failing metafield so the N/M count is meaningful
          if (errs.length) errs.forEach(e => prodErrors.push(e.message));
        } catch (e) {
          prodErrors.push(safeErr(e));
        }
      }
    }

    // Phase 2: product-level + variant updates, 10-concurrent, metafields already handled
    for (let i = 0; i < changes.length; i += 10) {
      await Promise.all(changes.slice(i, i + 10).map(async c => {
        try {
          await execSaveProduct(session, {
            productId:  c.productId,
            product:    c.product   || {},
            variants:   Object.values(c.variants || {}),
            metafields: [], // sent in Phase 1
          });
        } catch (e) {
          prodErrors.push(safeErr(e));
        }
      }));
    }

    sched.status     = 'executed';
    sched.executedAt = new Date().toISOString();
    sched.encToken   = null;
    if (prodErrors.length) {
      const uniqueMsgs = [...new Set(prodErrors)].slice(0, 3);
      sched.error = `${prodErrors.length}/${changes.length} products failed: ${uniqueMsgs.join('; ')}`;
    }
    track(prodErrors.length === 0 ? 'schedule_run' : 'schedule_partial', sched.shop, {
      products: changes.length, errors: prodErrors.length, isRevert: !!sched.linkedTo
    });
    const linkedRevert = schedules.find(s => s.linkedTo === sched.id && s.status === 'pending') || null;
    sendNotification(sched, prodErrors.length === 0, linkedRevert).catch(() => {});
  } catch (e) {
    sched.status = 'failed';
    sched.error  = safeErr(e);
    track('schedule_fail', sched.shop, { error: safeErr(e).slice(0, 120) });
    sendNotification(sched, false, null).catch(() => {});
  }
  await updateScheduleById(sched);
}

const _schedLocks = new Set(); // tracks schedule IDs currently executing
async function runDueSchedules() {
  if (!SCHED_SECRET) return;
  const schedules = await readSchedules();
  const due = schedules.filter(s =>
    s.status === 'pending' &&
    new Date(s.scheduledFor) <= new Date() &&
    !_schedLocks.has(s.id)
  );
  if (!due.length) return;
  console.log(`[scheduler] ${due.length} due schedule(s)`);
  due.forEach(s => _schedLocks.add(s.id));
  await Promise.all(due.map(async s => {
    try { await executeSchedule(s, schedules); }
    finally { _schedLocks.delete(s.id); }
  }));
}

if (!SCHED_SECRET) console.warn('[scheduler] WARNING: SCHED_SECRET not set — scheduling is disabled. Add it to your environment variables.');

// Recover + prune run async at startup (inside app.listen callback) and daily
setInterval(() => pruneSchedules().catch(e => console.error('[scheduler] prune:', e.message)), 24 * 60 * 60 * 1000).unref();

// Primary: check every 30s — no .unref() so it always fires
setInterval(() => runDueSchedules().catch(e => console.error('[scheduler]', e.message)), 30_000);
// Also run immediately on startup
runDueSchedules().catch(e => console.error('[scheduler] startup:', e.message));

// Debounced trigger: also run on any authenticated API request (catches server wakeups)
let _lastSchedCheck = 0;
function maybeRunSchedules() {
  const now = Date.now();
  if (now - _lastSchedCheck < 30_000) return;
  _lastSchedCheck = now;
  runDueSchedules().catch(() => {});
}

app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));
app.get('/terms',   (req, res) => res.sendFile(path.join(__dirname, 'public', 'terms.html')));
app.get('/bulk-edit-shopify-prices',       (req, res) => res.sendFile(path.join(__dirname, 'public', 'bulk-edit-shopify-prices.html')));
app.get('/shopify-schedule-price-changes', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-schedule-price-changes.html')));
app.get('/shopify-auto-revert-prices',     (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-auto-revert-prices.html')));
app.get('/shopify-black-friday-pricing', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-black-friday-pricing.html')));
app.get('/shopify-flash-sale', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-flash-sale.html')));
app.get('/shopify-bulk-compare-at-price', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-bulk-compare-at-price.html')));
app.get('/shopify-bulk-edit-tags', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-bulk-edit-tags.html')));
app.get('/shopify-bulk-edit-seo', (req, res) => res.sendFile(path.join(__dirname, 'public', 'shopify-bulk-edit-seo.html')));

app.get('/hp-v2', (req, res) => res.sendFile(path.join(__dirname, 'public', 'hp-v2.html')));
app.get('/hp-v3', (req, res) => res.sendFile(path.join(__dirname, 'public', 'hp-v3.html')));

app.get('/alternatives/matrixify',                (req, res) => res.sendFile(path.join(__dirname, 'public', 'alternatives', 'matrixify.html')));
app.get('/alternatives/hextom-bulk-product-editor', (req, res) => res.sendFile(path.join(__dirname, 'public', 'alternatives', 'hextom-bulk-product-editor.html')));
app.get('/alternatives/ablestar-bulk-product-editor', (req, res) => res.sendFile(path.join(__dirname, 'public', 'alternatives', 'ablestar-bulk-product-editor.html')));
app.get('/alternatives/shopify-bulk-editor',      (req, res) => res.sendFile(path.join(__dirname, 'public', 'alternatives', 'shopify-bulk-editor.html')));
app.get('/alternatives/easyflow',                 (req, res) => res.sendFile(path.join(__dirname, 'public', 'alternatives', 'easyflow.html')));

app.post('/api/feedback', feedbackLimiter, async (req, res) => {
  try {
    const { shop } = getSession(req);
    const message = String(req.body?.message || '').trim().slice(0, 2000);
    const email   = String(req.body?.email   || '').trim().slice(0, 200);
    if (!message) return res.status(400).json({ ok: false, error: 'Message required' });
    if (RESEND_API_KEY && CONTACT_TO) {
      const html = `<div style="font-family:sans-serif;max-width:520px">
        <h2 style="margin:0 0 16px">💬 Lederly user feedback</h2>
        <p><strong>Shop:</strong> ${shop}</p>
        ${email ? `<p><strong>Reply to:</strong> <a href="mailto:${email}">${email}</a></p>` : '<p><em>No reply email provided</em></p>'}
        <p style="margin-top:16px"><strong>Message:</strong></p>
        <p style="white-space:pre-wrap;background:#f5f5f3;padding:14px;border-radius:8px;font-size:14px;line-height:1.6">${message}</p>
        <p style="font-size:11px;color:#9ca3af;margin-top:16px">Sent from in-app feedback button · ${new Date().toISOString()}</p>
      </div>`;
      await sendEmail({ to: CONTACT_TO, subject: `💬 Feedback — ${shop}`, html });
    }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e) }); }
});

app.post('/api/contact', contactLimiter, async (req, res) => {
  try {
    if (!RESEND_API_KEY || !CONTACT_TO) throw new Error('Contact form not available right now.');
    const name    = String(req.body?.name    || '').trim().slice(0, 100);
    const email   = String(req.body?.email   || '').trim().slice(0, 200);
    const message = String(req.body?.message || '').trim().slice(0, 2000);
    if (!name)    throw new Error('Name is required.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Valid email is required.');
    if (!message) throw new Error('Message is required.');
    const html = `<div style="font-family:sans-serif;max-width:520px;color:#111"><h2 style="margin:0 0 16px">New message from Lederly contact form</h2><p><strong>Name:</strong> ${name}</p><p><strong>Email:</strong> ${email}</p><p style="margin-top:12px"><strong>Message:</strong></p><p style="white-space:pre-wrap;background:#f5f5f3;padding:12px;border-radius:8px;margin-top:6px">${message}</p></div>`;
    const result = await sendEmail({ to: CONTACT_TO, subject: `Lederly: message from ${name}`, html });
    if (!result.ok) throw new Error('Could not send message. Please try again later.');
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e) }); }
});

app.post('/api/waitlist', waitlistLimiter, async (req, res) => {
  try {
    const email  = String(req.body?.email  || '').trim().slice(0, 200);
    const source = String(req.body?.source || '').trim().slice(0, 80);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Valid email is required.');
    track('waitlist_signup', null, { email: email.replace(/(.{2}).*(@.*)/, '$1***$2'), source: source || undefined });
    if (RESEND_API_KEY && CONTACT_TO) {
      await sendEmail({ to: CONTACT_TO, subject: 'Lederly waitlist signup', html: `<p>New waitlist signup: <strong>${email}</strong></p>` });
    }
    if (RESEND_API_KEY) {
      sendEmail({
        to: email,
        subject: "You're on the Lederly waitlist 🌿",
        html: `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:0 auto;padding:32px 24px;color:#0e0e0c">
<div style="margin-bottom:32px">
  <table cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="width:36px;height:36px;background:#1a5c38;border-radius:8px;text-align:center;line-height:36px;color:#fff;font-weight:700;font-size:20px;font-family:Arial,sans-serif">L</td>
    <td style="padding-left:10px;font-size:13px;font-weight:600;color:#6b7280;letter-spacing:2px;text-transform:uppercase;font-family:Arial,sans-serif">LEDERLY</td>
  </tr></table>
</div>
<h1 style="font-size:26px;font-weight:700;margin:0 0 12px">You're on the list.</h1>
<p style="color:#6b7280;line-height:1.6;margin:0 0 20px">Thanks for signing up! We'll let you know as soon as a paid plan opens up.</p>
<p style="color:#6b7280;line-height:1.6;margin:0 0 28px">In the meantime, <strong style="color:#0e0e0c">Lederly is free right now</strong> — full access, no credit card needed.</p>
<a href="https://lederly.com/app" style="display:inline-block;background:#1a5c38;color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 24px;border-radius:10px">Try Lederly free →</a>
<p style="font-size:12px;color:#9ca3af;margin-top:32px;border-top:1px solid #e5e3de;padding-top:20px">You're receiving this because you signed up at lederly.com. No further emails unless you reply to this one.</p>
</div>`
      }).catch(() => {});
    }
    if (dbPool) {
      await dbPool.query(
        `CREATE TABLE IF NOT EXISTS waitlist (email TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())`
      ).catch(() => {});
      await dbPool.query(
        `INSERT INTO waitlist (email) VALUES ($1) ON CONFLICT DO NOTHING`, [email]
      ).catch(() => {});
    }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e) }); }
});

// Shopify admin opens apps inside an iframe — break out immediately to standalone
app.get('/shopify-open', (req, res) => {
  const shop = req.query.shop ? `?shop=${encodeURIComponent(String(req.query.shop))}` : '';
  res.removeHeader('X-Frame-Options');
  res.removeHeader('Content-Security-Policy');
  res.setHeader('Content-Type', 'text/html');
  res.send(`<!doctype html><html><head><meta charset="utf-8"><script>try{window.top.location.replace('/app${shop}');}catch(e){window.location.replace('/app${shop}');}</script></head><body></body></html>`);
});

// Serve /app
app.get('/app', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'app.html'));
});

// Handle OAuth callback redirect to /app
// Step 1 — if shop provided, redirect directly; otherwise redirect to Shopify account picker
app.get('/auth/start', authLimiter, async (req, res) => {
  if (!SHOPIFY_CLIENT_ID) return res.status(500).send('OAuth not configured.');
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = `${APP_URL}/auth/callback`;

  // If shop domain provided, go directly to that shop's OAuth
  if (req.query.shop) {
    let shop;
    try { shop = cleanShop(String(req.query.shop)); } catch { return res.status(400).send('Invalid shop.'); }
    await oauthStateSet(state, shop);
    return res.redirect(`https://${shop}/admin/oauth/authorize?client_id=${SHOPIFY_CLIENT_ID}&scope=${SHOPIFY_SCOPES}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`);
  }

  // No shop provided — return error
  return res.status(400).send('Missing shop domain. Please provide ?shop=your-store.myshopify.com');
});

// Step 2 — Shopify calls back with code
app.get('/auth/callback', authLimiter, async (req, res) => {
  if (!SHOPIFY_CLIENT_ID || !SHOPIFY_CLIENT_SECRET) return res.status(500).send('OAuth not configured.');
  const { code, state, shop: rawShop, hmac } = req.query;

  const storedShop = await oauthStateGet(String(state));
  if (!storedShop) return res.status(403).send('Invalid or expired state.');

  let shop;
  try { shop = cleanShop(String(rawShop || '')); } catch { return res.status(400).send('Invalid shop.'); }

  // HMAC validation
  const qCopy = { ...req.query }; delete qCopy.hmac;
  const msg  = Object.keys(qCopy).sort().map(k => `${k}=${qCopy[k]}`).join('&');
  const expected = crypto.createHmac('sha256', SHOPIFY_CLIENT_SECRET).update(msg).digest('hex');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(hmac || '', 'hex'), Buffer.from(expected, 'hex'))) return res.status(403).send('HMAC failed.');
  } catch { return res.status(403).send('HMAC failed.'); }

  // Exchange code for token
  try {
    const tr = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: SHOPIFY_CLIENT_ID, client_secret: SHOPIFY_CLIENT_SECRET, code, expiring: 1 })
    });
    const td = await tr.json();
    console.log('[token_exchange] keys:', Object.keys(td).join(','), 'has_expiry:', !!td.expires_in);
    if (!td.access_token) throw new Error('No token');
    track('connect', shop);
    // Register webhooks — fire-and-forget, duplicate registration is a harmless userError
    gql({ shop, token: td.access_token }, `
      mutation WebhookCreate($url: URL!) {
        webhookSubscriptionCreate(topic: APP_UNINSTALLED, webhookSubscription: { callbackUrl: $url, format: JSON }) {
          userErrors { message }
        }
      }`, { url: `${APP_URL}/webhooks/app/uninstalled` }).catch(() => {});
    gql({ shop, token: td.access_token }, `
      mutation WebhookCreate($url: URL!) {
        webhookSubscriptionCreate(topic: APP_SUBSCRIPTIONS_CANCELLED, webhookSubscription: { callbackUrl: $url, format: JSON }) {
          userErrors { message }
        }
      }`, { url: `${APP_URL}/webhooks/app/subscriptions/cancelled` }).catch(() => {});
    // Issue a short-lived one-time code — actual token never appears in URL or logs
    const onetimeCode = crypto.randomBytes(16).toString('hex');
    tokenStore.set(onetimeCode, { token: td.access_token, shop, exp: Date.now() + 30000 });
    res.redirect(`/app?shop=${encodeURIComponent(shop)}&code=${encodeURIComponent(onetimeCode)}`);
  } catch (e) {
    res.status(500).send(IS_PROD ? 'Authentication error.' : e.message);
  }
});

// Exchange one-time code for actual token — consumed immediately, expires in 30s
app.get('/auth/token', authLimiter, (req, res) => {
  const code = String(req.query.code || '').trim();
  if (!code || code.length > 64) return res.status(400).json({ ok: false, error: 'Invalid code.' });
  const entry = tokenStore.get(code);
  if (!entry || Date.now() > entry.exp) return res.status(410).json({ ok: false, error: 'Code expired. Please reconnect.' });
  tokenStore.delete(code);
  res.json({ ok: true, token: entry.token, shop: entry.shop });
});

// ── BILLING ───────────────────────────────────────────────

app.post('/billing/subscribe', apiLimiter, async (req, res) => {
  try {
    const { shop, token } = getSession(req);
    const { plan } = req.body || {};
    if (!PLAN_PRICES[plan]) throw new Error('Invalid plan');
    if (!dbPool) throw new Error('Database not configured');

    const cfg = PLAN_PRICES[plan];

    // Decide from Shopify's live subscriptions: never create the plan the store
    // already has, and keep the trial days left when the merchant changes plan.
    const live = await gql({ shop, token }, `
      query { currentAppInstallation { activeSubscriptions { id name trialDays createdAt } } }
    `);
    const change = planChange({
      activeSubs: live?.currentAppInstallation?.activeSubscriptions,
      storePlan: await getStorePlan(shop),
      planName: cfg.name,
    });
    if (change.alreadyActive) {
      await dbPool.query(
        `UPDATE store_plans SET plan=$1, shopify_charge_id=$2, trial_ends_at=NULL, updated_at=NOW() WHERE shop=$3`,
        [plan, change.subscriptionId, shop]
      );
      return res.json({ ok: true, alreadyActive: true, plan });
    }
    const { trialDays } = change;

    const state = crypto.randomBytes(16).toString('hex');
    const returnUrl = `${APP_URL}/billing/callback?state=${state}`;
    const encTok = encryptToken(token);
    await dbPool.query(
      `INSERT INTO billing_sessions (state, shop, plan, enc_token, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + interval '1 hour')
       ON CONFLICT (state) DO NOTHING`,
      [state, shop, plan, encTok]
    );

    // Dev/partner stores must get a *test* charge: Shopify never bills them and
    // doesn't ask for a payment method. Real merchants are never flagged as test —
    // if the lookup fails we fall back to a real charge, never the other way round.
    let isTest = false;
    try {
      const s = await gql({ shop, token }, `query { shop { plan { partnerDevelopment } } }`);
      isTest = s?.shop?.plan?.partnerDevelopment === true;
    } catch (e) {
      console.error('[billing/subscribe] dev-store check failed, using real charge:', e.message);
    }

    const d = await gql({ shop, token }, `
      mutation AppSubscriptionCreate($name: String!, $lineItems: [AppSubscriptionLineItemInput!]!, $returnUrl: URL!, $trialDays: Int, $test: Boolean) {
        appSubscriptionCreate(name: $name, returnUrl: $returnUrl, lineItems: $lineItems, trialDays: $trialDays, test: $test) {
          userErrors { field message }
          confirmationUrl
          appSubscription { id }
        }
      }`, {
      name: cfg.name,
      returnUrl,
      trialDays,
      test: isTest,
      lineItems: [{
        plan: {
          appRecurringPricingDetails: {
            price: { amount: cfg.price, currencyCode: 'EUR' },
            interval: 'EVERY_30_DAYS'
          }
        }
      }]
    });

    const sub = d?.appSubscriptionCreate;
    if (!sub) throw new Error('No response from Shopify billing API');
    const { userErrors, confirmationUrl } = sub;
    if (userErrors?.length) throw new Error(userErrors.map(e => e.message).join(', '));
    if (!confirmationUrl) throw new Error('No confirmationUrl returned by Shopify');

    res.json({ ok: true, confirmationUrl });
  } catch (e) {
    console.error('[billing/subscribe]', e.message);
    res.status(400).json({ ok: false, error: safeErr(e) });
  }
});

app.get('/billing/callback', async (req, res) => {
  try {
    const { state } = req.query;
    if (!state || !dbPool) return res.redirect('/app?billing_error=invalid');

    const r = await dbPool.query(
      `SELECT * FROM billing_sessions WHERE state=$1 AND expires_at > NOW()`,
      [state]
    );
    if (!r.rows[0]) return res.redirect('/app?billing_error=expired');

    const { shop, plan, enc_token } = r.rows[0];
    const token = decryptToken(enc_token);
    if (!token) return res.redirect('/app?billing_error=token_error');

    const d = await gql({ shop, token }, `
      query { currentAppInstallation { activeSubscriptions { id name } } }
    `);
    // Only the plan this session asked for counts: if the merchant declined it,
    // the subscription still live is the old one and the DB must not change.
    const activeSub = (d.currentAppInstallation?.activeSubscriptions || [])
      .find(s => s.name === PLAN_PRICES[plan]?.name);
    if (!activeSub) return res.redirect('/app?billing_error=not_active');

    await dbPool.query(
      `UPDATE store_plans SET plan=$1, shopify_charge_id=$2, trial_ends_at=NULL, updated_at=NOW() WHERE shop=$3`,
      [plan, activeSub.id, shop]
    );
    await dbPool.query(`DELETE FROM billing_sessions WHERE state=$1`, [state]);

    track('billing_activated', shop, { plan });
    res.redirect(`/app?billing_ok=${encodeURIComponent(plan)}`);
  } catch (e) {
    console.error('[billing/callback]', e.message);
    res.redirect('/app?billing_error=server_error');
  }
});

// ── API ───────────────────────────────────────────────────
// Piggyback schedule check on every API call (catches server wakeups from sleep)
app.use('/api/', (req, res, next) => { maybeRunSchedules(); next(); });

app.post('/api/test', apiLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const d = await gql(s, `query { shop { name myshopifyDomain email billingAddress { countryCode country } } }`);
    res.json({ ok: true, shop: d.shop });
    // Upsert store info (fire-and-forget)
    if (dbPool) {
      const { name, email: shopEmail, billingAddress } = d.shop;
      const cc = billingAddress?.countryCode || null;
      const country = billingAddress?.country || null;
      dbPool.query(
        `INSERT INTO store_info (shop, name, email, country_code, country, first_seen, last_seen)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
         ON CONFLICT (shop) DO UPDATE SET name=$2, email=COALESCE($3, store_info.email), country_code=$4, country=$5, last_seen=NOW()`,
        [s.shop, name || null, shopEmail || null, cc, country]
      ).catch(e => console.error('[db] store_info upsert:', e.message));
    }
    // Welcome email — fire-and-forget, only on first connect per shop
    isFirstConnect(s.shop).then(isNew => {
      if (isNew) {
        sendWelcomeEmail(s.shop, d.shop.name, d.shop.email).catch(() => {});
        fetch('https://ntfy.sh/lederly-new-store', {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain',
            'Title': 'New store connected',
            'Priority': 'high',
            'Tags': 'white_check_mark',
          },
          body: s.shop,
        }).then(r => console.log('[ntfy] status', r.status)).catch(e => console.error('[ntfy] error', e.message));
      }
    }).catch(() => {});
  } catch (e) { console.error('[api/test]', e.message); res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/products', apiLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const raw   = String(req.body?.query || '').trim().slice(0, 250);
    const after = req.body?.after ? String(req.body.after) : null;
    const terms = raw ? raw.split(',').map(t => t.trim().replace(/[^\w\s-]/g, '')).filter(Boolean) : [];
    const first = Math.min(Math.max(Number(req.body?.first || 50), 1), 100);
    const search = terms.length
      ? terms.map(t => `(title:*${t}* OR tag:${t} OR vendor:${t}* OR sku:${t}* OR barcode:${t}*)`).join(' OR ')
      : null;
    const d = await gql(s, `
      query Products($first:Int!, $query:String, $after:String) {
        products(first:$first, query:$query, after:$after, sortKey:UPDATED_AT, reverse:true) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id handle title status vendor tags descriptionHtml
            seo { title description }
            featuredImage { id url altText }
            collections(first:15) { nodes { id title } }
            metafields(first:50) { nodes { id namespace key type value } }
            variants(first:100) {
              nodes {
                id title sku barcode price compareAtPrice inventoryQuantity
                inventoryItem { id }
                metafields(first:50) { nodes { id namespace key type value } }
              }
            }
          }
        }
      }`, { first, query: search, after });
    track('products_load', s.shop, { n: d.products.nodes.length, more: d.products.pageInfo.hasNextPage });
    res.json({ ok: true, products: d.products.nodes, pageInfo: d.products.pageInfo });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/metafield-definitions', apiLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const d = await gql(s, `
      query MfDefs($first: Int!) {
        productDefs:  metafieldDefinitions(ownerType: PRODUCT,        first: $first) { nodes { namespace key name type { name } } }
        variantDefs:  metafieldDefinitions(ownerType: PRODUCTVARIANT, first: $first) { nodes { namespace key name type { name } } }
      }`, { first: 200 });
    const map = (nodes, ownerType) => nodes.map(def => ({
      namespace: def.namespace,
      key:       def.key,
      name:      def.name,
      type:      def.type?.name || 'single_line_text_field',
      ownerType,
    }));
    const definitions = [
      ...map(d.productDefs.nodes,  'PRODUCT'),
      ...map(d.variantDefs.nodes,  'PRODUCTVARIANT'),
    ];
    res.json({ ok: true, definitions });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/locations', apiLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const d = await gql(s, `query { locations(first: 50) { nodes { id name isActive } } }`);
    const locations = (d.locations?.nodes || []).filter(l => l.isActive);
    res.json({ ok: true, locations });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/inventory-levels', apiLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const { inventoryItemIds } = req.body || {};
    if (!Array.isArray(inventoryItemIds) || !inventoryItemIds.length || inventoryItemIds.length > 100) {
      throw new Error('Invalid inventoryItemIds');
    }
    inventoryItemIds.forEach(id => gid(id, 'InventoryItem'));

    const aliasQuery = inventoryItemIds.map((id, i) => `
      i${i}: inventoryItem(id: "${id}") {
        inventoryLevels(first: 50) {
          nodes {
            location { id name }
            quantities(names: ["available"]) { name quantity }
          }
        }
      }`).join('\n');
    const d = await gql(s, `query { ${aliasQuery} }`);

    const levels = {};
    inventoryItemIds.forEach((id, i) => {
      const nodes = d[`i${i}`]?.inventoryLevels?.nodes || [];
      levels[id] = nodes.map(n => ({
        locationId: n.location.id,
        name: n.location.name,
        quantity: n.quantities.find(q => q.name === 'available')?.quantity ?? 0,
      }));
    });
    res.json({ ok: true, levels });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/inventory-set', apiLimiter, writeLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const { quantities } = req.body || {};
    if (!Array.isArray(quantities) || !quantities.length || quantities.length > 100) throw new Error('Invalid quantities');

    const items = quantities.map(q => {
      gid(q.inventoryItemId, 'InventoryItem');
      gid(q.locationId, 'Location');
      const qty = Math.floor(Number(q.quantity));
      if (!Number.isFinite(qty) || qty < 0 || qty > 999999) throw new Error('Invalid quantity');
      return { inventoryItemId: q.inventoryItemId, locationId: q.locationId, quantity: qty };
    });

    // inventorySetQuantities is all-or-nothing: if ANY item in the batch isn't stocked at
    // its location yet, Shopify rejects the whole batch (confirmed empirically — a valid
    // item mixed with an invalid one does not partially commit). So: try the batch, and for
    // any item that fails specifically because the location isn't stocked, activate it
    // directly at the target quantity, then retry the set for whatever's left.
    let toSet = items, activated = 0;
    for (let attempt = 0; attempt < 2 && toSet.length; attempt++) {
      const d = await gql(s, `
        mutation InventorySet($input: InventorySetQuantitiesInput!) {
          inventorySetQuantities(input: $input) {
            inventoryAdjustmentGroup { id }
            userErrors { field message }
          }
        }`, { input: { name: 'available', reason: 'correction', ignoreCompareQuantity: true, quantities: toSet } });
      const errs = d.inventorySetQuantities?.userErrors || [];
      if (!errs.length) { toSet = []; break; }

      const notStockedIdx = new Set(), otherMsgs = [];
      for (const e of errs) {
        const idx = Number(e.field?.[2]);
        if (/not stocked at the location/i.test(e.message) && Number.isInteger(idx)) notStockedIdx.add(idx);
        else otherMsgs.push(e.message);
      }
      if (otherMsgs.length || !notStockedIdx.size || attempt === 1) {
        throw new Error(errs.map(e => e.message).join(', '));
      }

      const toActivate = toSet.filter((_, i) => notStockedIdx.has(i));
      toSet = toSet.filter((_, i) => !notStockedIdx.has(i));
      for (const it of toActivate) {
        const ad = await gql(s, `
          mutation InventoryActivate($inventoryItemId: ID!, $locationId: ID!, $available: Int) {
            inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) {
              inventoryLevel { id }
              userErrors { field message }
            }
          }`, { inventoryItemId: it.inventoryItemId, locationId: it.locationId, available: it.quantity });
        const aErrs = ad.inventoryActivate?.userErrors || [];
        if (aErrs.length) throw new Error(aErrs.map(e => e.message).join(', '));
        activated++;
      }
    }
    track('inventory_set', s.shop, { n: items.length, activated });
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// Activate a location for a variant that isn't stocked there yet (no InventoryLevel exists)
app.post('/api/inventory-activate', apiLimiter, writeLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const { inventoryItemId, locationId, quantity = 0 } = req.body || {};
    gid(inventoryItemId, 'InventoryItem');
    gid(locationId, 'Location');
    const qty = Math.floor(Number(quantity));
    if (!Number.isFinite(qty) || qty < 0 || qty > 999999) throw new Error('Invalid quantity');

    const d = await gql(s, `
      mutation InventoryActivate($inventoryItemId: ID!, $locationId: ID!, $available: Int) {
        inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) {
          inventoryLevel { id }
          userErrors { field message }
        }
      }`, { inventoryItemId, locationId, available: qty });
    const errs = d.inventoryActivate?.userErrors || [];
    if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
    track('inventory_activate', s.shop, {});
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/save-product', apiLimiter, writeLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const plan = await getStorePlan(s.shop);
    if (plan === 'expired' || plan === 'pending') return res.status(402).json({ ok: false, error: 'Choose a plan to continue.', expired: true });
    const { productId, product, variants = [], metafields = [] } = req.body || {};
    const results = [];

    // Update product fields
    if (productId && product && Object.keys(product).length) {
      gid(productId, 'Product');
      const input = { id: productId, ...safeProductInput(product) };
      const seo = safeSeo(product.seo);
      if (seo) input.seo = seo;
      if (product.altText !== undefined && product.imageId) {
        input.images = [{ id: String(product.imageId), altText: String(product.altText || '').slice(0, 512) }];
      }
      if (Object.keys(input).length > 1) {
        const d = await gql(s, `
          mutation ProductUpdate($input: ProductInput!) {
            productUpdate(input:$input) {
              product { id title status }
              userErrors { field message }
            }
          }`, { input });
        const errs = d.productUpdate.userErrors;
        if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
        results.push({ type: 'product', id: productId });
      }
    }

    // Update variants using productVariantsBulkUpdate
    if (Array.isArray(variants) && variants.length) {
      if (variants.length > 100) throw new Error('Too many variants');
      // Group variants by product
      const byProduct = {};
      for (const v of variants) {
        gid(v.id, 'ProductVariant');
        // Extract product ID from variant GID or use productId
        const pid = productId;
        if (!byProduct[pid]) byProduct[pid] = [];
        const input = { id: v.id };
        if (v.price          !== undefined) input.price          = money(v.price, 'price');
        if (v.compareAtPrice !== undefined) input.compareAtPrice = money(v.compareAtPrice, 'compareAtPrice');
        if (v.sku            !== undefined) input.inventoryItem  = { sku: String(v.sku || '').slice(0, 255) };
        if (v.barcode        !== undefined) input.barcode        = String(v.barcode || '').slice(0, 255);
        byProduct[pid].push(input);
      }
      for (const [pid, variantInputs] of Object.entries(byProduct)) {
        const d = await gql(s, `
          mutation VariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
            productVariantsBulkUpdate(productId: $productId, variants: $variants) {
              productVariants { id price compareAtPrice barcode inventoryItem { sku } }
              userErrors { field message }
            }
          }`, { productId: pid, variants: variantInputs });
        const errs = d.productVariantsBulkUpdate.userErrors;
        if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
        results.push({ type: 'variants', count: variantInputs.length });
      }
    }

    // Update metafields
    const cleanMf = safeMetafields(metafields);
    if (cleanMf.length) {
      const d = await gql(s, `
        mutation MetafieldsSet($metafields:[MetafieldsSetInput!]!) {
          metafieldsSet(metafields:$metafields) {
            metafields { id namespace key }
            userErrors { field message code }
          }
        }`, { metafields: cleanMf });
      const errs = d.metafieldsSet.userErrors;
      if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
      results.push({ type: 'metafields', count: cleanMf.length });
    }

    track('save', s.shop, { v: variants.length, mf: metafields.length });
    res.json({ ok: true, results });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// Bulk save — up to 20 products per request, processed 4-concurrent server-side
app.post('/api/save-products-bulk', apiLimiter, writeLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const products = req.body?.products;
    if (!Array.isArray(products) || !products.length) return res.status(400).json({ ok: false, error: 'No products' });
    if (products.length > 20) return res.status(400).json({ ok: false, error: 'Max 20 products per request' });

    const plan = await getStorePlan(s.shop);
    if (plan === 'expired' || plan === 'pending') return res.status(402).json({ ok: false, error: 'Choose a plan to continue.', expired: true });

    // Process 4 products concurrently per round — ~4× faster without hitting Shopify rate limits
    const INNER = 4;
    const results = new Array(products.length);
    for (let i = 0; i < products.length; i += INNER) {
      await Promise.allSettled(
        products.slice(i, i + INNER).map((p, localIdx) => {
          const idx = i + localIdx;
          const { productId, product, variants = [], metafields = [] } = p;
          const mf = (metafields || []).map(({ _idx, ...rest }) => rest);
          return execSaveProduct(s, { productId, product, variants, metafields: mf })
            .then(() => { results[idx] = { productId, ok: true }; })
            .catch(e => { results[idx] = { productId, ok: false, error: safeErr(e) }; });
        })
      );
    }

    const saved = results.filter(r => r?.ok).length;
    track('save', s.shop, { v: products.reduce((n, p) => n + (p.variants?.length || 0), 0), bulk: products.length });
    res.json({ ok: true, results });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// ── COLLECTIONS API ───────────────────────────────────────

// Get all collections (custom + smart)
app.post('/api/collections', apiLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const first = Math.min(Number(req.body?.first || 50), 100);
    const d = await gql(s, `
      query Collections($first: Int!) {
        collections(first: $first, sortKey: TITLE) {
          nodes {
            id
            title
            handle
            productsCount { count }
          }
        }
      }`, { first });
    res.json({ ok: true, collections: d.collections.nodes });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// Add products to a collection
app.post('/api/collection-add', apiLimiter, writeLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const { collectionId, productIds } = req.body || {};
    if (!collectionId || !Array.isArray(productIds) || !productIds.length) throw new Error('Missing collectionId or productIds');
    gid(collectionId, 'Collection');
    if (productIds.length > 100) throw new Error('Too many products (max 100)');
    productIds.forEach(id => gid(id, 'Product'));
    const d = await gql(s, `
      mutation CollectionAddProducts($id: ID!, $productIds: [ID!]!) {
        collectionAddProducts(id: $id, productIds: $productIds) {
          collection { id title productsCount { count } }
          userErrors { field message }
        }
      }`, { id: collectionId, productIds });
    const errs = d.collectionAddProducts.userErrors;
    if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
    res.json({ ok: true, collection: d.collectionAddProducts.collection });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// Remove products from a collection
app.post('/api/collection-remove', apiLimiter, writeLimiter, async (req, res) => {
  try {
    const s = getSession(req);
    const { collectionId, productIds } = req.body || {};
    if (!collectionId || !Array.isArray(productIds) || !productIds.length) throw new Error('Missing collectionId or productIds');
    gid(collectionId, 'Collection');
    productIds.forEach(id => gid(id, 'Product'));
    const d = await gql(s, `
      mutation CollectionRemoveProducts($id: ID!, $productIds: [ID!]!) {
        collectionRemoveProducts(id: $id, productIds: $productIds) {
          job { id }
          userErrors { field message }
        }
      }`, { id: collectionId, productIds });
    const errs = d.collectionRemoveProducts.userErrors;
    if (errs.length) throw new Error(errs.map(e => e.message).join(', '));
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// Public ping endpoint — no auth needed, safe to expose
// Used by external cron services (cron-job.org, UptimeRobot) to keep server alive
// and trigger schedule checks even when no users are active
app.get('/api/schedule/ping', async (req, res) => {
  if (PING_SECRET && req.query.secret !== PING_SECRET) {
    return res.status(401).json({ ok: false, error: 'Unauthorized. Provide ?secret=PING_SECRET' });
  }
  const before = await readSchedules();
  const pendingBefore = before.filter(s => s.status === 'pending').length;
  await runDueSchedules().catch(e => console.error('[ping]', e.message));
  const after = await readSchedules();
  const fileExists   = (() => { try { return fs.existsSync(SCHED_FILE); } catch { return false; } })();
  const dirWritable  = schedFileStatus() === 'writable';
  const now = new Date();
  const pendingList = after
    .filter(s => s.status === 'pending')
    .map(({ id, label, scheduledFor, notifyEmail }) => ({
      id, label, scheduledFor, notifyEmail: notifyEmail || '(none)',
      overdue: new Date(scheduledFor) <= now,
      secondsUntilDue: Math.round((new Date(scheduledFor) - now) / 1000),
    }));
  res.json({
    ok: true,
    ts: now.toISOString(),
    schedEnabled: !!SCHED_SECRET,
    schedFile: SCHED_FILE,
    fileExists,
    dirWritable,
    emailConfigured: !!RESEND_API_KEY,
    notifyFrom: NOTIFY_FROM || 'not set',
    totalSchedules:    after.length,
    pendingSchedules:  after.filter(s => s.status === 'pending').length,
    executedSchedules: after.filter(s => s.status === 'executed').length,
    failedSchedules:   after.filter(s => s.status === 'failed').length,
    justExecuted:      pendingBefore - after.filter(s => s.status === 'pending').length,
    pending: pendingList,
  });
});

// Test email endpoint — sends a real email so we can verify Resend config
app.post('/api/notify-test', apiLimiter, async (req, res) => {
  try {
    const { shop } = getSession(req);
    const { email } = req.body || {};
    if (!RESEND_API_KEY) return res.json({ ok: false, error: 'RESEND_API_KEY not set on server', emailConfigured: false });
    if (!NOTIFY_FROM)    return res.json({ ok: false, error: 'NOTIFY_FROM not set on server', emailConfigured: true });
    const to = (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) ? String(email).trim() : null;
    if (!to) return res.status(400).json({ ok: false, error: 'Provide a valid email address' });
    let html;
    try { html = buildEmailHtml({ shop, label: 'Email test', scheduledFor: new Date().toISOString(), executedAt: new Date().toISOString(), changes: [] }, true); }
    catch (renderErr) { return res.json({ ok: false, error: `Template error: ${renderErr.message}`, to, from: NOTIFY_FROM }); }
    const result = await sendEmail({ to, subject: '✅ Lederly — email test', html });
    if (!result.ok) return res.json({ ok: false, error: result.error, to, from: NOTIFY_FROM });
    res.json({ ok: true, sent: true, to, from: NOTIFY_FROM });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// ── SCHEDULE API ─────────────────────────────────────────

app.post('/api/schedule/create', apiLimiter, async (req, res) => {
  try {
    if (!SCHED_SECRET) throw new Error('Scheduling not enabled. Set SCHED_SECRET in environment variables.');
    const { shop, token } = getSession(req);
    const plan = await getStorePlan(shop);
    const limit = PLAN_SCHED_LIMIT[plan] ?? 5;
    if (isFinite(limit)) {
      const used = await countSchedsThisMonth(shop);
      const msg = plan === 'starter'
        ? `You've used all ${limit} schedules this month. Upgrade to Pro for unlimited scheduling.`
        : `You've reached the schedule limit for this month (${limit}). Upgrade your plan to continue.`;
      if (used >= limit) throw Object.assign(new Error(msg), { code: 'PLAN_LIMIT' });
    }
    const { scheduledFor, label, changes, linkedTo, notifyEmail: providedEmail, timezone: clientTz } = req.body || {};
    if (linkedTo && !PLAN_PRO_FEATURES.has(plan)) throw Object.assign(new Error('Auto-revert is a Pro feature. Upgrade to Pro to use it.'), { code: 'PLAN_LIMIT' });
    if (!scheduledFor) throw new Error('Missing scheduledFor');
    const dt = new Date(scheduledFor);
    if (isNaN(dt.getTime())) throw new Error('Invalid scheduledFor');
    if (dt <= new Date()) throw new Error('Scheduled time must be in the future');
    if (!Array.isArray(changes) || !changes.length || changes.length > 500) throw new Error('Invalid changes');
    if (!label || !String(label).trim()) throw new Error('Label is required');
    let notifyEmail = '';
    if (providedEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(providedEmail))) {
      notifyEmail = String(providedEmail).trim().slice(0, 200);
    } else {
      try {
        const sd = await gql({ shop, token }, `query { shop { email } }`);
        notifyEmail = sd.shop?.email || '';
      } catch {}
    }
    const id = crypto.randomBytes(12).toString('hex');
    let safeTimezone = NOTIFY_TZ;
    if (clientTz && typeof clientTz === 'string') {
      try { Intl.DateTimeFormat(undefined, { timeZone: clientTz }); safeTimezone = clientTz; } catch {}
    }
    const sched = {
      id, shop,
      createdAt: new Date().toISOString(),
      scheduledFor: dt.toISOString(),
      timezone: safeTimezone,
      label: String(label).trim().slice(0, 120),
      linkedTo: linkedTo || null,
      notifyEmail,
      changes,
      encToken: encryptToken(token),
      status: 'pending',
      executedAt: null,
      error: null,
    };
    if (!await insertSchedule(sched)) throw new Error('Could not save schedule. Check DATABASE_URL or mount a Volume and set SCHED_FILE=/data/schedules.json');
    track('schedule_create', shop, { products: (changes||[]).length });
    const { encToken: _, ...safe } = sched;
    res.json({ ok: true, schedule: safe });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/schedule/list', apiLimiter, async (req, res) => {
  try {
    const { shop } = getSession(req);
    const schedules = await readSchedules();
    const mine = schedules
      .filter(s => s.shop === shop)
      .map(({ encToken: _, ...rest }) => {
        // For done schedules strip the full changes array — the client only needs
        // count + first image. Pending schedules keep full data for badge rendering.
        if (['executed', 'cancelled'].includes(rest.status)) {
          const firstProductImage = (rest.changes || []).reduce((acc, c) => acc || c.productImage || '', '');
          return { ...rest, changesCount: (rest.changes || []).length, changes: firstProductImage ? [{ productImage: firstProductImage }] : [] };
        }
        return rest;
      })
      .sort((a, b) => new Date(b.scheduledFor) - new Date(a.scheduledFor));
    const persistWarning = !process.env.DATABASE_URL && !process.env.SCHED_FILE;
    const plan = await getStorePlan(shop);
    const schedLimit = PLAN_SCHED_LIMIT[plan] ?? 0;
    const { end: periodEnd } = await currentPeriod(shop);
    const schedUsed = await countSchedsThisMonth(shop);
    const trialInfo = await getTrialInfo(shop);
    res.json({ ok: true, schedules: mine, persistWarning, plan, schedLimit: isFinite(schedLimit) ? schedLimit : null, schedUsed, periodEnd: periodEnd.toISOString(), trialInfo });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/schedule/update', apiLimiter, async (req, res) => {
  try {
    const { shop } = getSession(req);
    const { id, label, scheduledFor, notifyEmail: providedEmail, timezone: clientTz } = req.body || {};
    if (!id) throw new Error('Missing id');
    const schedules = await readSchedules();
    const sched = schedules.find(s => s.id === id && s.shop === shop);
    if (!sched) throw new Error('Schedule not found');
    if (sched.status !== 'pending') throw new Error('Only pending schedules can be edited');
    if (label !== undefined) {
      if (!String(label).trim()) throw new Error('Label is required');
      sched.label = String(label).trim().slice(0, 120);
    }
    if (scheduledFor !== undefined) {
      const dt = new Date(scheduledFor);
      if (isNaN(dt.getTime())) throw new Error('Invalid scheduledFor');
      if (dt <= new Date()) throw new Error('Scheduled time must be in the future');
      sched.scheduledFor = dt.toISOString();
    }
    if (providedEmail !== undefined) {
      sched.notifyEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(providedEmail).trim())
        ? String(providedEmail).trim().slice(0, 200) : '';
    }
    if (clientTz && typeof clientTz === 'string') {
      try { Intl.DateTimeFormat(undefined, { timeZone: clientTz }); sched.timezone = clientTz; } catch {}
    }
    await updateScheduleById(sched);
    const { encToken: _, ...safe } = sched;
    res.json({ ok: true, schedule: safe });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/schedule/delete', apiLimiter, async (req, res) => {
  try {
    const { shop } = getSession(req);
    const { id } = req.body || {};
    if (!id) throw new Error('Missing id');
    const schedules = await readSchedules();
    const idx = schedules.findIndex(s => s.id === id && s.shop === shop);
    if (idx === -1) throw new Error('Schedule not found');
    if (!['failed', 'cancelled'].includes(schedules[idx].status)) throw new Error('Only failed or cancelled schedules can be deleted');
    await deleteScheduleById(id);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/schedule/cancel', apiLimiter, async (req, res) => {
  try {
    const { shop } = getSession(req);
    const { id } = req.body || {};
    if (!id) throw new Error('Missing id');
    const schedules = await readSchedules();
    const sched = schedules.find(s => s.id === id && s.shop === shop);
    if (!sched) throw new Error('Schedule not found');
    if (!['pending', 'failed'].includes(sched.status)) throw new Error('Cannot cancel this schedule');
    sched.status = 'cancelled';
    sched.encToken = null;
    await updateScheduleById(sched);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

app.post('/api/schedule/run', apiLimiter, writeLimiter, async (req, res) => {
  try {
    if (!SCHED_SECRET) throw new Error('Scheduling not enabled.');
    const { shop } = getSession(req);
    const { id } = req.body || {};
    if (!id) throw new Error('Missing id');
    const schedules = await readSchedules();
    const sched = schedules.find(s => s.id === id && s.shop === shop);
    if (!sched) throw new Error('Schedule not found');
    if (!['pending', 'failed'].includes(sched.status)) throw new Error('Schedule cannot be run');
    if (!sched.encToken) throw new Error('Token unavailable — please recreate this schedule');
    sched.status = 'pending'; sched.error = null;
    await executeSchedule(sched, schedules);
    const { encToken: _, ...safe } = sched;
    res.json({ ok: true, schedule: safe });
  } catch (e) { res.status(400).json({ ok: false, error: safeErr(e), requestId: req.requestId }); }
});

// Client-side event tracking (landing page + app actions)
app.post('/api/track', trackLimiter, (req, res) => {
  const event = String(req.body?.event || '').trim();
  if (!TRACK_ALLOWED.has(event)) return res.status(400).json({ ok: false });
  const meta = {};
  if (req.body?.type)   meta.type   = String(req.body.type).slice(0, 50);
  if (req.body?.ref)    meta.ref    = String(req.body.ref).slice(0, 150);
  if (req.body?.path)   meta.path   = String(req.body.path).slice(0, 200);
  if (req.body?.source) meta.source = String(req.body.source).slice(0, 100);
  let shop = null;
  try { shop = cleanShop(req.headers['x-shopify-shop']); } catch {}
  track(event, shop, meta);
  res.json({ ok: true });
});

app.get('/api/admin/stats', async (req, res) => {
  const secret = req.headers['x-ping-secret'] || req.query.secret;
  if (PING_SECRET && secret !== PING_SECRET) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const uptimeSec = Math.floor((Date.now() - analytics.start) / 1000);
  const uptime = `${Math.floor(uptimeSec/3600)}h ${Math.floor((uptimeSec%3600)/60)}m`;

  if (!dbPool) {
    return res.json({
      ok: true, mode: 'memory', uptime,
      stores: { total: analytics.stores.size, active7d: 0, active30d: 0 },
      funnel: {}, events: analytics.counts, daily: {},
      note: 'No DATABASE_URL — data resets on restart'
    });
  }

  try {
    const excludeShops = (req.query.exclude || '').split(',').map(s => s.trim()).filter(Boolean);
    // Keep null-shop events (page_view, cta_click etc.) even when excluding shops
    const excl      = excludeShops.length ? `AND (shop IS NULL OR shop != ALL($1::text[]))` : '';
    const excl_shop = excludeShops.length ? `AND shop != ALL($1::text[])` : '';
    const ep        = excludeShops.length ? [excludeShops] : [];

    const [totalR, active7R, active30R, eventsR, dailyR, funnelR, deepR, sourcesR, refsR] = await Promise.all([
      dbPool.query(`SELECT COUNT(DISTINCT shop) as n FROM analytics_events WHERE event='connect' AND shop IS NOT NULL ${excl}`, ep),
      dbPool.query(`SELECT COUNT(DISTINCT shop) as n FROM analytics_events WHERE shop IS NOT NULL AND ts >= NOW()-INTERVAL '7 days' ${excl}`, ep),
      dbPool.query(`SELECT COUNT(DISTINCT shop) as n FROM analytics_events WHERE shop IS NOT NULL AND ts >= NOW()-INTERVAL '30 days' ${excl}`, ep),
      dbPool.query(`
        SELECT event,
          COUNT(*) as total,
          COUNT(*) FILTER (WHERE ts >= NOW()-INTERVAL '7 days')  as d7,
          COUNT(*) FILTER (WHERE ts >= NOW()-INTERVAL '30 days') as d30
        FROM analytics_events WHERE 1=1 ${excl} GROUP BY event ORDER BY total DESC`, ep),
      dbPool.query(`
        SELECT to_char(ts AT TIME ZONE 'UTC','YYYY-MM-DD') as date, event, COUNT(*) as n
        FROM analytics_events WHERE ts >= NOW()-INTERVAL '90 days' ${excl}
        GROUP BY 1,2 ORDER BY 1`, ep),
      dbPool.query(`
        SELECT
          (SELECT COUNT(DISTINCT shop) FROM analytics_events WHERE event='connect'         AND shop IS NOT NULL ${excl_shop}) as connected,
          (SELECT COUNT(DISTINCT shop) FROM analytics_events WHERE event='save'            AND shop IS NOT NULL ${excl_shop}) as saved,
          (SELECT COUNT(DISTINCT shop) FROM analytics_events WHERE event='schedule_create' AND shop IS NOT NULL ${excl_shop}) as scheduled,
          (SELECT COUNT(DISTINCT shop) FROM analytics_events WHERE event='demo_start'      AND shop IS NOT NULL ${excl_shop}) as demoed,
          (SELECT COUNT(*) FROM analytics_events WHERE event='page_view' AND ts >= NOW()-INTERVAL '30 days') as pv_30d,
          (SELECT COUNT(*) FROM analytics_events WHERE event='page_view' AND ts >= NOW()-INTERVAL '7 days')  as pv_7d,
          (SELECT COUNT(*) FROM analytics_events WHERE event='cta_click' AND ts >= NOW()-INTERVAL '30 days') as cta_30d`, ep),
      dbPool.query(`
        SELECT
          COALESCE(SUM((meta->>'v')::int) FILTER (WHERE event='save'), 0)                          AS variants_saved,
          COALESCE(SUM((meta->>'n')::int) FILTER (WHERE event='products_load'), 0)                 AS products_loaded,
          COUNT(*) FILTER (WHERE event='save')                                                      AS total_saves,
          COUNT(*) FILTER (WHERE event='save_attempt')                                             AS total_save_attempts,
          COUNT(DISTINCT shop) FILTER (WHERE event='save'          AND shop IS NOT NULL)            AS stores_saved,
          COUNT(DISTINCT shop) FILTER (WHERE event='products_load' AND shop IS NOT NULL)            AS stores_loaded,
          COUNT(*) FILTER (WHERE event='bulk_action')                                               AS total_bulk_actions,
          COUNT(DISTINCT shop) FILTER (WHERE event='bulk_action'   AND shop IS NOT NULL)            AS stores_bulk,
          COUNT(*) FILTER (WHERE event='schedule_run')                                             AS schedule_runs_ok,
          COUNT(*) FILTER (WHERE event='schedule_partial')                                         AS schedule_runs_partial,
          COUNT(*) FILTER (WHERE event='schedule_fail')                                            AS schedule_runs_fail,
          COUNT(*) FILTER (WHERE event='app_open')                                                 AS app_opens
        FROM analytics_events WHERE 1=1 ${excl}`, ep),
      dbPool.query(`SELECT meta->>'source' as source, COUNT(*) as n FROM analytics_events WHERE event='beta_source' AND meta->>'source' IS NOT NULL ${excl} GROUP BY 1 ORDER BY 2 DESC`, ep).catch(() => ({ rows: [] })),
      dbPool.query(`SELECT COALESCE(meta->>'ref','direct') as ref, COUNT(*) as n FROM analytics_events WHERE event='page_view' GROUP BY 1 ORDER BY 2 DESC LIMIT 20`).catch(() => ({ rows: [] })),
    ]);

    const events = {};
    for (const r of eventsR.rows) events[r.event] = { total: +r.total, d7: +r.d7, d30: +r.d30 };

    const daily = {};
    for (const r of dailyR.rows) {
      if (!daily[r.date]) daily[r.date] = {};
      daily[r.date][r.event] = +r.n;
    }

    const f  = funnelR.rows[0] || {};
    const dR = deepR.rows[0]  || {};
    const storesConnected = +totalR.rows[0].n;
    const storesSaved     = +dR.stores_saved;
    const totalSaves      = +dR.total_saves;
    const storesLoaded    = +dR.stores_loaded;

    res.json({
      ok: true, mode: 'postgres', uptime,
      stores: { total: storesConnected, active7d: +active7R.rows[0].n, active30d: +active30R.rows[0].n },
      funnel: {
        page_views_30d: +f.pv_30d, page_views_7d: +f.pv_7d,
        cta_clicks_30d: +f.cta_30d,
        demoed: +f.demoed, connected: +f.connected, saved: +f.saved, scheduled: +f.scheduled,
      },
      deep: {
        variants_saved:        +dR.variants_saved,
        products_loaded:       +dR.products_loaded,
        total_saves:           totalSaves,
        total_save_attempts:   +dR.total_save_attempts,
        total_bulk_actions:    +dR.total_bulk_actions,
        app_opens:             +dR.app_opens,
        schedule_runs_ok:      +dR.schedule_runs_ok,
        schedule_runs_partial: +dR.schedule_runs_partial,
        schedule_runs_fail:    +dR.schedule_runs_fail,
        save_success_rate:     +dR.total_save_attempts > 0
          ? Math.round(totalSaves / +dR.total_save_attempts * 100) : null,
        schedule_reliability:  (+dR.schedule_runs_ok + +dR.schedule_runs_fail + +dR.schedule_runs_partial) > 0
          ? Math.round(+dR.schedule_runs_ok / (+dR.schedule_runs_ok + +dR.schedule_runs_fail + +dR.schedule_runs_partial) * 100) : null,
        activation_rate:       storesConnected > 0 ? Math.round(storesSaved / storesConnected * 100) : 0,
        avg_saves_per_store:   storesSaved > 0 ? +(totalSaves / storesSaved).toFixed(1) : 0,
        avg_products_per_store:storesLoaded > 0 ? Math.round(+dR.products_loaded / storesLoaded) : 0,
        avg_bulk_per_store:    +dR.stores_bulk > 0 ? +(+dR.total_bulk_actions / +dR.stores_bulk).toFixed(1) : 0,
      },
      events, daily,
      beta_sources: (sourcesR?.rows || []).map(r => ({ source: r.source, n: +r.n })),
      traffic_refs: (refsR?.rows || []).map(r => ({ ref: r.ref, n: +r.n })),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: IS_PROD ? 'Stats error' : e.message });
  }
});

app.delete('/api/admin/reset-analytics', async (req, res) => {
  const secret = req.headers['x-ping-secret'] || req.query.secret;
  if (PING_SECRET && secret !== PING_SECRET) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (!dbPool) return res.json({ ok: false, error: 'No DB' });
  try {
    const r = await dbPool.query('DELETE FROM analytics_events');
    res.json({ ok: true, deleted: r.rowCount });
  } catch (e) {
    res.status(500).json({ ok: false, error: IS_PROD ? 'Reset error' : e.message });
  }
});

// Delete all stores except the ones listed in ?keep=shop1,shop2
app.delete('/api/admin/purge-stores', async (req, res) => {
  const secret = req.headers['x-ping-secret'] || req.query.secret;
  if (PING_SECRET && secret !== PING_SECRET) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (!dbPool) return res.json({ ok: false, error: 'No DB' });
  const keep = (req.query.keep || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!keep.length) return res.status(400).json({ ok: false, error: 'Provide ?keep=shop1,shop2 — at least one shop to keep is required' });
  try {
    const [p, u, i, s, a] = await Promise.all([
      dbPool.query(`DELETE FROM store_plans      WHERE shop != ALL($1::text[])`, [keep]),
      dbPool.query(`DELETE FROM store_usage      WHERE shop != ALL($1::text[])`, [keep]),
      dbPool.query(`DELETE FROM store_info       WHERE shop != ALL($1::text[])`, [keep]),
      dbPool.query(`DELETE FROM schedules        WHERE data->>'shop' != ALL($1::text[])`, [keep]),
      dbPool.query(`DELETE FROM analytics_events WHERE shop IS NOT NULL AND shop != ALL($1::text[])`, [keep]),
    ]);
    res.json({ ok: true, kept: keep, deleted: {
      store_plans: p.rowCount, store_usage: u.rowCount,
      store_info: i.rowCount, schedules: s.rowCount,
      analytics_events: a.rowCount,
    }});
  } catch (e) {
    res.status(500).json({ ok: false, error: IS_PROD ? 'Purge error' : e.message });
  }
});

app.post('/api/admin/set-plan', async (req, res) => {
  const secret = req.headers['x-ping-secret'] || req.query.secret;
  if (PING_SECRET && secret !== PING_SECRET) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  const { shop, plan } = req.body || {};
  if (!shop || !['basic', 'starter', 'pro', 'beta'].includes(plan)) return res.status(400).json({ ok: false, error: 'Invalid shop or plan' });
  if (!dbPool) return res.status(500).json({ ok: false, error: 'No database' });
  try {
    await dbPool.query(
      `INSERT INTO store_plans (shop, plan, updated_at) VALUES ($1, $2, NOW())
       ON CONFLICT (shop) DO UPDATE SET plan=$2, updated_at=NOW()`,
      [shop, plan]
    );
    res.json({ ok: true, shop, plan });
  } catch (e) {
    res.status(500).json({ ok: false, error: IS_PROD ? 'Error' : e.message });
  }
});

app.get('/api/admin/stores', async (req, res) => {
  const secret = req.headers['x-ping-secret'] || req.query.secret;
  if (PING_SECRET && secret !== PING_SECRET) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (!dbPool) return res.json({ ok: true, stores: [] });
  try {
    const r = await dbPool.query(`
      SELECT
        si.shop,
        COALESCE(si.name, si.shop) AS name,
        si.email,
        COALESCE(si.country_code, '—') AS country_code,
        COALESCE(si.country, '—') AS country,
        COALESCE(sp.plan, 'basic') AS plan,
        sp.trial_ends_at,
        sp.shopify_charge_id,
        si.first_seen,
        si.last_seen,
        COUNT(ae.id) FILTER (WHERE ae.event='connect') AS connects,
        COUNT(ae.id) FILTER (WHERE ae.event='save') AS saves,
        COUNT(ae.id) FILTER (WHERE ae.event='schedule_run') AS schedules_run
      FROM store_info si
      LEFT JOIN store_plans sp ON sp.shop = si.shop
      LEFT JOIN analytics_events ae ON ae.shop = si.shop
      GROUP BY si.shop, si.name, si.email, si.country_code, si.country, sp.plan, sp.trial_ends_at, sp.shopify_charge_id, si.first_seen, si.last_seen
      ORDER BY si.last_seen DESC NULLS LAST
      LIMIT 200
    `);
    res.json({ ok: true, stores: r.rows });
  } catch (e) {
    res.status(500).json({ ok: false, error: IS_PROD ? 'Error' : e.message });
  }
});

app.post('/api/admin/auth', express.json(), (req, res) => {
  const { secret } = req.body || {};
  if (PING_SECRET && secret !== PING_SECRET) return res.status(401).json({ ok: false });
  res.json({ ok: true });
});

app.get('/admin', (req, res) => {
  res.removeHeader('Content-Security-Policy');
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/api/schedule/recap/:id', async (req, res) => {
  const { id } = req.params;
  const { token } = req.query;
  if (!SCHED_SECRET || token !== schedRecapToken(id)) return res.status(403).send('Invalid or expired link.');
  const sched = (await readSchedules()).find(s => s.id === id);
  if (!sched) return res.status(404).send('Schedule not found.');
  const changes = sched.changes || [];
  const tz = sched.timezone || NOTIFY_TZ;
  const dt = new Date(sched.executedAt || sched.scheduledFor)
    .toLocaleString('en-GB', { day:'numeric', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit', timeZone: tz });
  const FL2 = { status:'Status', vendor:'Vendor', title:'Title', tags:'Tags', productType:'Type', bodyHtml:'Description' };
  const rows = changes.map(c => {
    const title = c.productTitle || c.productId.split('/').pop();
    const img = c.productImage ? `<img src="${c.productImage.replace(/"/g,'&quot;')}" width="36" height="36" style="border-radius:6px;object-fit:cover;vertical-align:top;margin-right:10px;border:1px solid #f0f0ec;flex-shrink:0">` : '';
    const lines = [];
    const lbl = (s) => `<span style="color:#9ca3af;font-size:10px;text-transform:uppercase;letter-spacing:.05em;font-weight:600">${s}</span>`;
    const old = (s) => `<span style="text-decoration:line-through;color:#b0b0a8">${s}</span>`;
    const nw  = (s) => `<strong style="color:#1a5c38">${s}</strong>`;
    // Product-level fields — one line each
    Object.entries(c.product || {}).forEach(([f, nv]) => {
      if (f === 'seo') return;
      lines.push(`${lbl(FL2[f]||f)} ${old(fmtField(f,c.before?.[f]))} → ${nw(fmtField(f,nv))}`);
    });
    // Variants — one line per variant, price+compareAt combined on same line
    Object.entries(c.variants || {}).forEach(([vid, v]) => {
      const vb = c.variantsBefore?.[vid];
      const vtag = vb?.title && vb.title !== 'Default Title' ? `<span style="color:#9ca3af"> (${vb.title})</span>` : '';
      const parts = [];
      if (v.price !== undefined) parts.push(`${lbl('Price')} ${old(fmtPrice(vb?.price))} → ${nw(fmtPrice(v.price))}`);
      if (v.compareAtPrice !== undefined) parts.push(`${lbl('Compare')} ${old(fmtPrice(vb?.compareAtPrice))} → ${nw(fmtPrice(v.compareAtPrice))}`);
      if (parts.length) lines.push(`${vtag} ${parts.join(' &nbsp;·&nbsp; ')}`);
    });
    const mfc = (c.metafields||[]).length;
    if (mfc) lines.push(`${lbl('Metafields')} ${mfc} field${mfc!==1?'s':''} updated`);
    const detailHtml = lines.length
      ? `<div style="font-size:12px;margin-top:5px;color:#374151;display:flex;flex-direction:column;gap:3px">${lines.map(l=>`<div style="line-height:1.5">${l}</div>`).join('')}</div>`
      : '';
    return `<tr><td style="padding:12px 0;border-bottom:1px solid #f3f3f1;vertical-align:top"><div style="display:flex;align-items:flex-start">${img}<div style="flex:1;min-width:0"><div style="font-size:13px;font-weight:600;color:#0e0e0c">${title}</div>${detailHtml}</div></div></td></tr>`;
  }).join('');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>All changes · ${sched.label}</title><style>*{box-sizing:border-box}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;background:#eeecea;margin:0;padding:40px 20px 60px;-webkit-font-smoothing:antialiased}.card{background:#fff;border-radius:20px;max-width:580px;margin:0 auto;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.07),0 0 0 1px rgba(0,0,0,.05)}.bar{background:#1a5c38;height:5px}.head{padding:28px 36px 20px;border-bottom:1px solid #f3f3f1}.logo{display:flex;align-items:center;gap:8px;margin-bottom:18px;text-decoration:none}.logo-m{background:#1a5c38;border-radius:6px;width:24px;height:24px;display:flex;align-items:center;justify-content:center;color:#fff;font-size:9px;font-weight:700;letter-spacing:.04em}.logo-n{font-size:11px;font-weight:600;color:#4b5563;letter-spacing:.12em;text-transform:uppercase}h1{margin:0 0 6px;font-size:18px;font-weight:700;color:#0e0e0c;letter-spacing:-.02em}p.sub{margin:0;font-size:13px;color:#9ca3af}.body{padding:8px 36px 16px}table{width:100%;border-collapse:collapse}.dl{display:inline-block;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534;text-decoration:none;font-size:12px;font-weight:600;padding:8px 16px;border-radius:8px;margin:16px 0 8px}.foot{padding:16px 36px;border-top:1px solid #f3f3f1;font-size:12px;color:#9ca3af}</style></head><body><div class="card"><div class="bar"></div><div class="head"><a href="${APP_URL}" class="logo"><div class="logo-m">L</div><span class="logo-n">Lederly</span></a><h1>${sched.label}</h1><p class="sub">${dt} &nbsp;·&nbsp; ${sched.shop} &nbsp;·&nbsp; ${changes.length} product${changes.length!==1?'s':''} updated</p></div><div class="body"><a href="/api/schedule/recap/${id}/csv?token=${token}" class="dl">↓ Download CSV</a><table>${rows}</table></div><div class="foot">Sent by <a href="${APP_URL}" style="color:#1a5c38;text-decoration:none;font-weight:500">Lederly</a> — bulk product editing for Shopify</div></div></body></html>`);
});

app.get('/api/schedule/recap/:id/csv', async (req, res) => {
  const { id } = req.params;
  const { token } = req.query;
  if (!SCHED_SECRET || token !== schedRecapToken(id)) return res.status(403).send('Invalid or expired link.');
  const sched = (await readSchedules()).find(s => s.id === id);
  if (!sched) return res.status(404).send('Schedule not found.');
  const csv = buildChangesCSV(sched.changes || []);
  const label = (sched.label || id).slice(0, 40).replace(/[^a-z0-9]/gi, '-');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="lederly-${label}.csv"`);
  res.send(csv);
});

app.use((req, res) => {
  if (req.accepts('html')) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  res.status(404).json({ ok: false, error: 'Not found' });
});
app.use((err, req, res, _n) => res.status(err.status || 500).json({ ok: false, error: safeErr(err), requestId: req.requestId }));

const server = app.listen(PORT, async () => {
  console.log(`Lederly on http://localhost:${PORT}`);
  console.log(`OAuth: ${SHOPIFY_CLIENT_ID ? 'OK' : 'NOT configured'}`);
  console.log(`Storage: ${dbPool ? 'PostgreSQL' : `file (${SCHED_FILE})`}`);
  if (SCHED_SECRET) {
    const existing = await readSchedules();
    console.log(`Scheduling: ENABLED — ${existing.length} schedule(s), ${existing.filter(s=>s.status==='pending').length} pending`);
    if (!dbPool && IS_PROD && SCHED_FILE === path.join(__dirname, 'schedules.json')) {
      console.warn('[scheduler] WARNING: no DATABASE_URL and SCHED_FILE at default path. Schedules will be LOST on redeploy. Set DATABASE_URL or mount a Railway Volume.');
    }
    await recoverStuckSchedules();
    await pruneSchedules();
  } else {
    console.log(`Scheduling: DISABLED (set SCHED_SECRET)`);
  }
  console.log(`Email timezone: ${NOTIFY_TZ}`);
  if (PING_SECRET) console.log(`Ping endpoint: protected`);
  else console.log(`Ping endpoint: OPEN (set PING_SECRET to protect it)`);
});

function alertError(label, err) {
  console.error(`[${label}]`, err);
  if (RESEND_API_KEY && CONTACT_TO) {
    sendEmail({
      to: CONTACT_TO,
      subject: `🚨 Lederly ${label}`,
      html: `<pre style="font-family:monospace;font-size:13px;white-space:pre-wrap">${String(err?.stack || err)}</pre>`
    }).catch(() => {});
  }
}

process.on('uncaughtException',  (err)    => alertError('uncaughtException', err));
process.on('unhandledRejection', (reason) => alertError('unhandledRejection', reason));

process.on('SIGTERM', async () => {
  console.log('[shutdown] SIGTERM received — closing gracefully');
  // Stop accepting new connections
  server.close(async () => {
    if (dbPool) {
      await dbPool.end().catch(e => console.error('[shutdown] pool end:', e.message));
    }
    console.log('[shutdown] clean exit');
    process.exit(0);
  });
  // Force exit after 10s if something hangs
  setTimeout(() => { console.error('[shutdown] forced exit after timeout'); process.exit(1); }, 10000).unref();
});
