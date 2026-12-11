const axios = require('axios');

// Katalog boyutu ve OpenAI maliyeti: tum katalog her mesajda prompt'a giriyor.
// Varsayilan 50 urun; Render'da MAX_PRODUCTS env'i ile degistirilebilir.
const MAX_PRODUCTS = Math.max(1, parseInt(process.env.MAX_PRODUCTS, 10) || 50);
const DESC_MAX = 150;

// Token yoksa (yeni Shopify mağazaları artık shpat_ token veremiyor) herkese açık
// vitrin API'sine (/products.json) düşeriz. Bu modda sipariş sorgulama YOK ve
// stok adedi bilinmez (sadece stokta var/yok).
function hasToken(tenant) {
  return !!tenant.shopify_token;
}

function createClient(tenant) {
  if (!hasToken(tenant)) {
    return axios.create({
      baseURL: `https://${tenant.shopify_url}`,
      headers: { 'Accept': 'application/json' },
      timeout: 15000
    });
  }
  return axios.create({
    baseURL: `https://${tenant.shopify_url}/admin/api/2026-07`, // Guncel stabil surum -- eskisi (2024-01) suresi dolmus, sessizce farkli bir surume dusuyordu
    headers: {
      'X-Shopify-Access-Token': tenant.shopify_token,
      'Content-Type': 'application/json'
    }
  });
}

// Shopify cursor-tabanlı sayfalama kullanır (page_info), offset/page numarası
// değil. Sonraki sayfa Link header'ında "rel=next" olarak gelir.
// GÜVENLİK/DAYANIKLILIK: sınırsız döngüye girmemek için MAX_PAGES ile üst
// sınır koyduk — çok büyük kataloglarda bile makul sürede biter, sistem
// promptu da aşırı büyümez.
function parseNextPageInfo(linkHeader) {
  if (!linkHeader) return null;
  const match = linkHeader.split(',').find(part => part.includes('rel="next"'));
  if (!match) return null;
  const urlMatch = match.match(/<([^>]+)>/);
  if (!urlMatch) return null;
  const pageInfo = new URL(urlMatch[1]).searchParams.get('page_info');
  return pageInfo || null;
}

// NOT: Tüm ürün kataloğu systemprompt.js'de JSON olarak LLM'e gömülüyor.
// Bu yüzden sayfalamayı sınırsız açmak yerine MAX_PRODUCTS ile makul bir
// üst sınır koyuyoruz — yoksa büyük katalogda system prompt devasa büyür,
// hem OpenAI maliyeti hem de context limiti sorun olur. 200 ürün çoğu KOBİ
// mağazası için yeterli; daha büyük kataloglar için ürünleri LLM'e tamamen
// gömmek yerine arama/RAG tabanlı bir yaklaşım gerekir (ayrı bir konu).
async function fetchPublicProducts(tenant) {
  const client = createClient(tenant);
  const PER_PAGE = Math.min(250, MAX_PRODUCTS);
  let products = [];
  for (let page = 1; page <= 20; page++) {
    const response = await client.get(`/products.json?limit=${PER_PAGE}&page=${page}`);
    const batch = response.data.products || [];
    products = products.concat(batch);
    if (products.length >= MAX_PRODUCTS) return products.slice(0, MAX_PRODUCTS);
    if (batch.length < PER_PAGE) break;
  }
  return products;
}

async function fetchAllProducts(tenant) {
  if (!hasToken(tenant)) return fetchPublicProducts(tenant);
  const client = createClient(tenant);
  const PER_PAGE = Math.min(250, MAX_PRODUCTS); // Shopify'ın izin verdiği maksimum 250
  const MAX_PAGES = 20;        // sonsuz döngü riskine karşı mutlak üst sınır

  let products = [];
  let pageInfo = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    // Shopify'da page_info kullanılırken status/fields gibi filtreler tekrar gönderilemez
    const FIELDS = 'id,title,handle,body_html,variants,options,images';
    const query = pageInfo
      ? `/products.json?limit=${PER_PAGE}&page_info=${pageInfo}&fields=${FIELDS}`
      : `/products.json?limit=${PER_PAGE}&status=active&fields=${FIELDS}`;
    const response = await client.get(query);
    products = products.concat(response.data.products);

    if (products.length >= MAX_PRODUCTS) {
      products = products.slice(0, MAX_PRODUCTS);
      break;
    }

    pageInfo = parseNextPageInfo(response.headers.link);
    if (!pageInfo) break;
  }

  return products;
}

// Stok: adet SADECE Shopify stok takibi açıksa ve satış durdurma politikası varsa güvenilir.
//  - Herkese açık modda (token yok) sadece v.available (true/false) bilinir.
//  - Takip kapalıysa (inventory_management null) adet anlamsız (0 gelebilir): stok alanı verilmez → bot "Stokta" der.
//  - Takip açık + 'continue' politikası: stok bitse de satılır → alan verilmez (0 diyip yanlış "yok" dememek için).
function variantStock(v) {
  if (v.inventory_quantity === undefined) {           // herkese açık mod
    return v.available === false ? 0 : undefined;
  }
  if (!v.inventory_management) return undefined;      // takip kapalı
  if (v.inventory_quantity <= 0 && v.inventory_policy === 'continue') return undefined;
  return v.inventory_quantity;
}

async function getProducts(tenant) {
  const rawProducts = await fetchAllProducts(tenant);

  return rawProducts.map(p => {
    // Varyantlar (sku yok, "Default Title" gibi anlamsız başlıklar yok)
    const variants = p.variants.map(v => {
      const item = { id: v.id, price: v.price };
      const st = variantStock(v);
      if (st !== undefined) item.stock = st;
      if (v.title && v.title !== 'Default Title') item.title = v.title;
      return item;
    });

    // Seçenekler (beden, renk vb.); tek varyantlı ürünlerde "Title" seçeneği atlanır
    const options = p.options
      .filter(o => !(o.values.length === 1 && o.values[0] === 'Default Title'))
      .map(o => ({ name: o.name, values: o.values }));

    // Açıklamayı temizle (HTML taglarını sil) ve kısalt
    const description = p.body_html
      ? p.body_html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().substring(0, DESC_MAX)
      : null;

    // Görsel URL'sinden ?v=... kısmını at (kısaltır, görsel aynı kalır)
    const image = p.images?.[0]?.src ? p.images[0].src.split('?')[0] : null;

    const out = {
      id: p.id,
      title: p.title,
      price: p.variants[0].price,
      variants,
      url: `https://${tenant.shopify_url}/products/${p.handle}` // "Ürüne Git" butonu için
    };
    const firstStock = variantStock(p.variants[0]);
    if (firstStock !== undefined) out.stock = firstStock;
    if (description) out.description = description;
    if (image) out.image = image;
    if (options.length) out.options = options;
    return out;
  });
}

async function getOrdersByEmail(tenant, email) {
  if (!hasToken(tenant)) return []; // token'sız modda sipariş sorgulanamaz
  const client = createClient(tenant);
  const response = await client.get(`/orders.json?email=${encodeURIComponent(email)}&status=any&limit=50`);
  return response.data.orders.map(o => ({
    id: o.order_number,
    date: o.created_at.split('T')[0],
    status: o.financial_status,
    fulfillment: o.fulfillment_status,
    total: o.total_price,
    tracking: o.fulfillments?.[0]?.tracking_number || 'Henüz yok',
    items: o.line_items.map(i => i.name)
  }));
}

module.exports = { getProducts, getOrdersByEmail };