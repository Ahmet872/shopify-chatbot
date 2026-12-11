const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
let pool = null;

function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      keepAlive: true,          // TCP keepalive — Render'ın ağ tarafında sessizce
                                 // kapattığı boşta bağlantıları azaltır
      max: 10,                  // free/basic Postgres planlarında bağlantı limiti
                                 // düşük, tek instance için 10 fazlasıyla yeterli
      idleTimeoutMillis: 30000, // 30sn boşta kalan bağlantıyı biz kapatalım,
                                 // Render'ın beklenmedik şekilde kesmesini beklemeyelim
      connectionTimeoutMillis: 10000
    });

    // Havuzdaki boşta bir bağlantıda (aktif query yokken) oluşan hata pg
    // tarafından pool'a 'error' event'i olarak düşer. Dinlenmezse Node bunu
    // yakalanmamış exception sayıp PROCESS'İ ÇÖKERTEBİLİR — servisin "ayakta
    // ama DB hatası veriyor" yerine tamamen restart atmasına yol açar.
    // Burada sadece logluyoruz; havuz bir sonraki query'de otomatik yeni
    // bağlantı açar, elle bir şey yapmaya gerek yok.
    pool.on('error', (err) => {
      console.error('[DB] Havuzda beklenmeyen bağlantı hatası (görmezden geliniyor):', err.message);
    });
  }
  return pool;
}

// Render Postgres ara sıra boşta bağlantıları kendi tarafında kapatıyor;
// pg bunu "Connection terminated unexpectedly" diye fırlatıyor. Bu genelde
// geçici bir durum — havuz otomatik yeni bağlantı açar, bir kere daha
// denemek çoğu zaman yeterli. Sadece bağlantı kaynaklı hatalarda retry
// yapar, gerçek query/syntax hatalarında hemen fırlatır.
async function withRetry(fn, retries = 1) {
  try {
    return await fn();
  } catch (err) {
    const isConnError =
      (err.message && err.message.includes('Connection terminated')) ||
      err.code === 'ECONNRESET' ||
      err.code === 'ETIMEDOUT' ||
      err.code === '57P01'; // Postgres: admin tarafından bağlantı sonlandırıldı
    if (isConnError && retries > 0) {
      console.warn('[DB] Bağlantı hatası, yeniden deneniyor:', err.message);
      await new Promise(r => setTimeout(r, 300));
      return withRetry(fn, retries - 1);
    }
    throw err;
  }
}

async function init() {
  const p = getPool();

  await p.query(`
    CREATE TABLE IF NOT EXISTS tenants (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT UNIQUE NOT NULL,
      platform TEXT NOT NULL DEFAULT 'shopify',
      store_name TEXT,
      store_language TEXT DEFAULT 'Türkçe',
      shopify_url TEXT,
      shopify_token TEXT,
      wc_url TEXT,
      wc_key TEXT,
      wc_secret TEXT,
      openai_key TEXT,
      whatsapp TEXT,
      shipping_days TEXT DEFAULT '3-5',
      shipping_company TEXT DEFAULT 'Yurtiçi Kargo',
      return_days TEXT DEFAULT '14',
      admin_password TEXT DEFAULT '1234',
      active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      message TEXT NOT NULL,
      store TEXT DEFAULT 'shopify',
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL DEFAULT 'default',
      session_id TEXT UNIQUE NOT NULL,
      store TEXT,
      first_message TEXT,
      message_count INTEGER DEFAULT 0,
      customer_email TEXT,
      customer_name TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // Mevcut tablolara tenant_id kolonu ekle (migration - zaten varsa hata vermez)
  await p.query(`
    ALTER TABLE conversations ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'default';
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS customer_email TEXT;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS customer_name TEXT;
  `).catch(() => {}); // Kolon zaten varsa sessizce geç

  // Aylık sohbet kotası (0 = limitsiz). Varsayılan 2000 sohbet/ay.
  await p.query(`
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS monthly_chat_limit INTEGER DEFAULT 2000
  `).catch(() => {});
  // Para birimi (fiyatlar bu birimle yazılır). Varsayılan TL.
  await p.query(`
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'TL'
  `).catch(() => {});

  // Leads tablosunu da burada oluştur — ayrı çağırmayı unutma riski yok
  await p.query(`
    CREATE TABLE IF NOT EXISTS leads (
      id SERIAL PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      session_id TEXT,
      name TEXT,
      email TEXT,
      phone TEXT,
      interested_product TEXT,
      notes TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);

  // ─── PLAIN TEXT ŞİFRE MİGRATIONU ─────────────────────────────────────────
  // DB'deki eski plain-text şifreleri bulup bcrypt hash'e çevir.
  // $2b$ ile başlıyorsa zaten hash — atla. Aksi halde hashle ve yaz.
  const { rows: allTenants } = await p.query('SELECT id, admin_password FROM tenants');
  for (const t of allTenants) {
    if (!t.admin_password.startsWith('$2b$') && !t.admin_password.startsWith('$2a$')) {
      const hashed = await bcrypt.hash(t.admin_password, 10);
      await p.query('UPDATE tenants SET admin_password = $1 WHERE id = $2', [hashed, t.id]);
      console.log(`Tenant #${t.id} şifresi hashlendi ✓`);
    }
  }

  console.log('PostgreSQL bağlandı ✓');
}

async function getTenant(tenantId) {
  const p = getPool();
  return withRetry(async () => {
    const result = await p.query(
      'SELECT * FROM tenants WHERE tenant_id = $1 AND active = TRUE',
      [tenantId]
    );
    return result.rows[0] || null;
  });
}

async function getAllTenants() {
  const p = getPool();
  const result = await p.query(
    'SELECT * FROM tenants WHERE active = TRUE ORDER BY created_at ASC'
  );
  return result.rows;
}

async function createTenant(data) {
  const p = getPool();

  // Mevcut tenant mı? Yeni tenant için şifre ZORUNLU (varsayılan '1234' kaldırıldı).
  const existing = await p.query('SELECT id FROM tenants WHERE tenant_id = $1', [data.tenant_id]);
  const isNew = existing.rows.length === 0;
  const rawPassword = (data.admin_password || '').trim();
  if (isNew && rawPassword.length < 6) {
    throw new Error('Admin şifresi zorunlu ve en az 6 karakter olmalı.');
  }
  // Şifreyi hashle — plain text asla veritabanına yazılmaz. Mevcut tenant'ta boşsa eski şifre korunur.
  const hashedPassword = rawPassword ? await bcrypt.hash(rawPassword, 10) : null;

  const limitRaw = parseInt(data.monthly_chat_limit, 10);
  const monthlyLimit = isNaN(limitRaw) ? null : Math.max(0, limitRaw);
  const currency = (data.currency || '').trim().substring(0, 8) || null;

  // Güncellemede BOŞ bırakılan alanlar mevcut değeri silmez (COALESCE ile korunur).
  const result = await p.query(`
    INSERT INTO tenants (
      tenant_id, platform, store_name, store_language,
      shopify_url, shopify_token,
      wc_url, wc_key, wc_secret,
      openai_key, whatsapp,
      shipping_days, shipping_company, return_days, admin_password, monthly_chat_limit, currency
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, COALESCE($16, 2000), COALESCE($17, 'TL'))
    ON CONFLICT (tenant_id) DO UPDATE SET
      platform = EXCLUDED.platform,
      store_name = EXCLUDED.store_name,
      store_language = EXCLUDED.store_language,
      shopify_url = COALESCE(EXCLUDED.shopify_url, tenants.shopify_url),
      shopify_token = COALESCE(EXCLUDED.shopify_token, tenants.shopify_token),
      wc_url = COALESCE(EXCLUDED.wc_url, tenants.wc_url),
      wc_key = COALESCE(EXCLUDED.wc_key, tenants.wc_key),
      wc_secret = COALESCE(EXCLUDED.wc_secret, tenants.wc_secret),
      openai_key = COALESCE(EXCLUDED.openai_key, tenants.openai_key),
      whatsapp = COALESCE(EXCLUDED.whatsapp, tenants.whatsapp),
      shipping_days = EXCLUDED.shipping_days,
      shipping_company = EXCLUDED.shipping_company,
      return_days = EXCLUDED.return_days,
      admin_password = COALESCE(EXCLUDED.admin_password, tenants.admin_password),
      monthly_chat_limit = COALESCE($16, tenants.monthly_chat_limit),
      currency = COALESCE($17, tenants.currency)
    RETURNING *
  `, [
    data.tenant_id, data.platform, data.store_name, data.store_language || 'Türkçe',
    data.shopify_url || null, data.shopify_token || null,
    data.wc_url || null, data.wc_key || null, data.wc_secret || null,
    data.openai_key || null, data.whatsapp || null,
    data.shipping_days || '3-5', data.shipping_company || 'Yurtiçi Kargo',
    data.return_days || '14', hashedPassword, monthlyLimit, currency
  ]);
  return result.rows[0];
}

async function saveMessage(tenantId, sessionId, role, message, store = 'shopify') {
  const p = getPool();
  await p.query(
    'INSERT INTO conversations (tenant_id, session_id, role, message, store) VALUES ($1, $2, $3, $4, $5)',
    [tenantId, sessionId, role, message, store]
  );
  await p.query(`
    INSERT INTO sessions (tenant_id, session_id, store, first_message, message_count)
    VALUES ($1, $2, $3, $4, 1)
    ON CONFLICT (session_id) DO UPDATE SET
      message_count = sessions.message_count + 1,
      updated_at = NOW()
  `, [tenantId, sessionId, store, message]);
}

// Bu ay (UTC ayı) başlayan sohbet (session) sayısı — kota kontrolü için.
async function countMonthlySessions(tenantId) {
  const p = getPool();
  const r = await p.query(
    "SELECT COUNT(*) FROM sessions WHERE tenant_id = $1 AND created_at >= date_trunc('month', NOW())",
    [tenantId]
  );
  return parseInt(r.rows[0].count, 10);
}

async function getStats(tenantId = null) {
  const p = getPool();

  if (tenantId) {
    const totalSessions = await p.query(
      'SELECT COUNT(*) FROM sessions WHERE tenant_id = $1', [tenantId]
    );
    const totalMessages = await p.query(
      'SELECT COUNT(*) FROM conversations WHERE tenant_id = $1', [tenantId]
    );
    const todaySessions = await p.query(
      'SELECT COUNT(*) FROM sessions WHERE DATE(created_at) = CURRENT_DATE AND tenant_id = $1',
      [tenantId]
    );
    const topQuestions = await p.query(`
      SELECT message, COUNT(*) as count FROM conversations
      WHERE role = 'user' AND tenant_id = $1
      GROUP BY message ORDER BY count DESC LIMIT 5
    `, [tenantId]);

    return {
      totalSessions: parseInt(totalSessions.rows[0].count),
      totalMessages: parseInt(totalMessages.rows[0].count),
      todaySessions: parseInt(todaySessions.rows[0].count),
      topQuestions: topQuestions.rows
    };
  }

  // tenantId yoksa tüm sistem (master admin)
  const totalSessions = await p.query('SELECT COUNT(*) FROM sessions');
  const totalMessages = await p.query('SELECT COUNT(*) FROM conversations');
  const todaySessions = await p.query(
    'SELECT COUNT(*) FROM sessions WHERE DATE(created_at) = CURRENT_DATE'
  );
  const topQuestions = await p.query(`
    SELECT message, COUNT(*) as count FROM conversations
    WHERE role = 'user'
    GROUP BY message ORDER BY count DESC LIMIT 5
  `);

  return {
    totalSessions: parseInt(totalSessions.rows[0].count),
    totalMessages: parseInt(totalMessages.rows[0].count),
    todaySessions: parseInt(todaySessions.rows[0].count),
    topQuestions: topQuestions.rows
  };
}

async function getAllSessions(tenantId = null) {
  const p = getPool();
  const filter = tenantId ? `WHERE tenant_id = $1` : '';
  const params = tenantId ? [tenantId] : [];

  const result = await p.query(`
    SELECT session_id, tenant_id, store, first_message, message_count,
           created_at, updated_at, customer_email, customer_name
    FROM sessions
    ${filter}
    ORDER BY updated_at DESC
    LIMIT 50
  `, params);
  return result.rows;
}

async function getSessionMessages(sessionId) {
  const p = getPool();
  const result = await p.query(`
    SELECT role, message, created_at
    FROM conversations
    WHERE session_id = $1
    ORDER BY created_at ASC
  `, [sessionId]);
  return result.rows;
}

async function updateSessionEmail(sessionId, email) {
  const p = getPool();
  await p.query(
    'UPDATE sessions SET customer_email = $1 WHERE session_id = $2',
    [email, sessionId]
  );
}

// Tenant admin şifresini bcrypt ile doğrula
async function verifyAdminPassword(tenant, plainPassword) {
  return bcrypt.compare(plainPassword, tenant.admin_password);
}

// Master admin'in bir tenant sifresini sifirlamasi icin - hash'i cagiran
// taraf uretir, burasi sadece yazar. Ayri bir Pool acmak yerine mevcut
// paylasilan pool'u kullanir (SSL ayarlari tek yerde yonetilir).
async function updateAdminPasswordHash(tenantId, hashedPassword) {
  const p = getPool();
  await p.query('UPDATE tenants SET admin_password = $1 WHERE tenant_id = $2', [hashedPassword, tenantId]);
}

// ─── LEADS ────────────────────────────────────────────────────────────────────
// NOT: leads tablosu zaten init() içinde oluşturuluyor — burada ayrıca
// initLeads() diye bir fonksiyon vardı, hiçbir yerden çağrılmıyordu ve
// aynı CREATE TABLE'ı tekrar ediyordu. Kaldırıldı.

async function saveLead(tenantId, sessionId, data) {
  const p = getPool();
  await p.query(`
    INSERT INTO leads (tenant_id, session_id, name, email, phone, interested_product, notes)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT DO NOTHING
  `, [tenantId, sessionId, data.name || null, data.email || null, data.phone || null, data.product || null, data.notes || null]);
}

async function getLeads(tenantId) {
  const p = getPool();
  const result = await p.query(`
    SELECT * FROM leads WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100
  `, [tenantId]);
  return result.rows;
}


async function getSessionBySessionId(sessionId) {
  const p = getPool();
  const result = await p.query(
    'SELECT * FROM sessions WHERE session_id = $1',
    [sessionId]
  );
  return result.rows[0] || null;
}

module.exports = {
  init, getTenant, getAllTenants, createTenant,
  saveMessage, getStats, getAllSessions,
  getSessionMessages, updateSessionEmail,
  verifyAdminPassword, getSessionBySessionId, saveLead, getLeads,
  updateAdminPasswordHash,
  countMonthlySessions
};

// ─── PENDING ORDER EMAIL (DB'de kalıcı) ──────────────────────────────────────
// Restart sonrası pendingOrderEmail RAM'den siliniyor.
// sessions tablosundaki pending_order_email kolonunu kullanıyoruz.

async function setPendingOrderEmail(sessionId, value) {
  const p = getPool();
  // Kolon henüz yoksa oluştur (migration)
  await p.query(`
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS pending_order_email BOOLEAN DEFAULT FALSE
  `).catch(() => {});
  await p.query(
    'UPDATE sessions SET pending_order_email = $1 WHERE session_id = $2',
    [value, sessionId]
  );
}

async function getPendingOrderEmail(sessionId) {
  const p = getPool();
  // Kolon yoksa false döndür
  try {
    const result = await p.query(
      'SELECT pending_order_email FROM sessions WHERE session_id = $1',
      [sessionId]
    );
    return result.rows[0]?.pending_order_email ?? false;
  } catch (_) {
    return false;
  }
}

module.exports = Object.assign(module.exports, { setPendingOrderEmail, getPendingOrderEmail });