'use strict';
// Back office for the shop owner.
const path = require('node:path');
const { q, tx, getSetting, setSetting } = require('../db');
const shop = require('../lib/shop');
const reports = require('../lib/reports');
const reviewsLib = require('../lib/reviews');
const { encrypt, decrypt } = require('../lib/crypto');
const { normalizeTarget } = require('../lib/promptpay');
const { asyncRouter, requireAdmin, requireOwner, imageUpload, saveImage, parseBaht } = require('../lib/web');
const audit = require('../lib/audit');
const notify = require('../lib/notify');
const listingsLib = require('../lib/listings');
const storage = require('../lib/storage');

const router = asyncRouter();
router.use(requireAdmin);
// Staff accounts do the daily work (slips, delivery, top-ups, codes, IDs, reviews, problem reports).
// Everything about money, prices, promotions, settings and the team is for the owner only.
const OWNER_ONLY = /^\/(reports|settings|staff|catalog|games|packages|products|coupons|flash|banners|announce|gifts|members|wheel)(\/|\.csv|$)|^\/users\/\d+\/(balance|points)$|^\/items\/\d+\/refund$/;
router.use((req, res, next) => {
  res.locals.isOwner = req.user.role === 'admin';
  return OWNER_ONLY.test(req.path) ? requireOwner(req, res, next) : next();
});
router.use(async (req, res, next) => {
  res.locals.counts = {
    ...(await q.get(`SELECT
      (SELECT COUNT(*) FROM orders WHERE status = 'verifying') AS verify,
      (SELECT COUNT(*) FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status = 'paid' AND i.status IN ('pending','processing','failed')) AS todo,
      (SELECT COUNT(*) FROM topups WHERE status = 'verifying') AS topups,
      (SELECT COUNT(*) FROM reviews WHERE status = 'visible' AND rating <= 2 AND reply IS NULL) AS reviews,
      (SELECT COUNT(*) FROM tickets WHERE status = 'open') AS tickets`)),
  };
  next();
});
require('./admin-promo')(router);
require('./admin-support')(router);
require('./admin-team')(router);
const listingUpload = imageUpload();
const afterUpload = (req, res, next) => req.app.locals.csrfCheck(req, res, next);
const back = (req, res, fallback) => res.redirect(req.get('referer') || fallback);
// Optional cost field: blank = not entered (NULL).
// Prices typed by the admin: ฿0.01 to ฿1,000,000 (catches an extra zero or two).
const MAX_PRICE = 100000000;
function parsePrice(v, what = 'ราคา') {
  const p = parseBaht(v);
  if (!Number.isFinite(p) || p <= 0) throw new shop.ShopError(`กรอก${what}เป็นตัวเลข เช่น 199 หรือ 49.50`);
  if (p > MAX_PRICE) throw new shop.ShopError(`${what}สูงเกินไป (สูงสุด ฿1,000,000) ตรวจว่าพิมพ์ 0 เกินหรือไม่`);
  return p;
}
const text = (v, max) => String(v ?? '').trim().slice(0, max);
// "Saved" message, or a warning when the cost typed is above the selling price (selling would lose money).
function savedMsg(req, okText, price, cost) {
  if (cost != null && cost > price) req.flash('error', `${okText} แต่ต้นทุน ${shop.baht(cost)} สูงกว่าราคาขาย ${shop.baht(price)} ขายแล้วจะขาดทุน ตรวจตัวเลขอีกครั้ง`);
  else req.flash('ok', okText);
}
function parseCost(v) {
  if (v === undefined || String(v).trim() === '') return null;
  const c = parseBaht(v);
  if (!Number.isFinite(c) || c < 0) throw new shop.ShopError('ต้นทุนไม่ถูกต้อง');
  if (c > MAX_PRICE) throw new shop.ShopError('ต้นทุนสูงเกินไป ตรวจว่าพิมพ์ 0 เกินหรือไม่');
  return c;
}

// ---------- overview ----------
router.get('/', async (req, res) => {
  const today = await q.get("SELECT COALESCE(SUM(total),0) AS sales, COUNT(*) AS n FROM orders WHERE status IN ('paid','completed') AND (paid_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date");
  const week = await q.get("SELECT COALESCE(SUM(total),0) AS sales FROM orders WHERE status IN ('paid','completed') AND paid_at >= now() - interval '7 days'");
  const balances = (await q.get("SELECT COALESCE(SUM(balance),0) AS s FROM users WHERE role = 'user'")).s;
  const verifying = await q.all("SELECT o.*, u.name AS customer FROM orders o JOIN users u ON u.id = o.user_id WHERE o.status = 'verifying' ORDER BY o.id LIMIT 10");
  const todo = await q.all(`SELECT i.*, o.id AS order_id, u.name AS customer FROM order_items i JOIN orders o ON o.id = i.order_id JOIN users u ON u.id = o.user_id
                      WHERE o.status = 'paid' AND i.status IN ('pending','processing','failed') ORDER BY o.paid_at LIMIT 10`);
  const lowStock = (await q.all(`SELECT p.*, (SELECT COUNT(*) FROM codes c WHERE c.product_id = p.id AND ${shop.codeUsable('c')}) AS "left"
                          FROM products p WHERE p.delivery = 'code' AND p.active = 1 ORDER BY "left" LIMIT 8`)).filter((p) => p.left < 5);
  const openTickets = await q.all("SELECT t.id, t.topic, t.order_id, u.name FROM tickets t JOIN users u ON u.id = t.user_id WHERE t.status = 'open' ORDER BY t.updated_at LIMIT 6");
  res.render('admin/overview', { section: 'overview', today, week, balances, verifying, todo, lowStock, openTickets, TOPICS: require('../lib/tickets').TOPICS, noPromptPay: !getSetting('promptpay_id') });
});

// ---------- orders ----------
const ORDER_FILTERS = [
  { id: 'verify', label: 'รอตรวจสลิป', where: "o.status = 'verifying'" },
  { id: 'todo', label: 'รอส่งของ', where: "o.status = 'paid'" },
  { id: 'pending', label: 'รอชำระ', where: "o.status = 'pending_payment'" },
  { id: 'done', label: 'สำเร็จ', where: "o.status = 'completed'" },
  { id: 'off', label: 'ยกเลิก/คืนเงิน', where: "o.status IN ('cancelled','refunded')" },
  { id: 'all', label: 'ทั้งหมด', where: '1=1' },
];

router.get('/orders', async (req, res) => {
  const f = ORDER_FILTERS.find((x) => x.id === req.query.f) || ORDER_FILTERS[0];
  const term = String(req.query.q || '').trim();
  const like = `%${term}%`;
  const rows = await q.all(`SELECT o.*, u.name AS customer, u.email FROM orders o JOIN users u ON u.id = o.user_id
                      WHERE ${f.where} ${term ? 'AND (CAST(o.id AS TEXT) = ? OR u.email ILIKE ? OR u.name ILIKE ?)' : ''}
                      ORDER BY o.id DESC LIMIT 200`, ...(term ? [term.replace('#', ''), like, like] : []));
  res.render('admin/orders', { section: 'orders', filters: ORDER_FILTERS, f: f.id, term, orders: await shop.orderViews(rows) });
});

router.get('/orders/:id', async (req, res) => {
  const o = await q.get('SELECT o.*, u.name AS customer, u.email, u.phone FROM orders o JOIN users u ON u.id = o.user_id WHERE o.id = ?', Number(req.params.id));
  if (!o) return res.status(404).render('error', { title: 'ไม่พบคำสั่งซื้อ', message: '' });
  const tks = await q.all('SELECT id, topic, status, order_item_id, updated_at FROM tickets WHERE order_id = ? ORDER BY id DESC', o.id);
  const T = require('../lib/tickets');
  res.render('admin/order', { section: 'orders', o: await shop.orderView(o, { reveal: true }), tks, TOPICS: T.TOPICS, TSTATUS: T.STATUS,
    log: await audit.recent({ ref: `order:${o.id}`, limit: 20 }), ACTIONS: audit.ACTIONS });
});

router.post('/orders/:id/approve', async (req, res) => {
  await shop.markPaid(Number(req.params.id));
  await audit.log(req, 'order_approve', `order:${Number(req.params.id)}`);
  req.flash('ok', `ยืนยันการชำระเงิน #${req.params.id} แล้ว ระบบส่งโค้ด/ไอดีอัตโนมัติให้แล้ว`);
  back(req, res, '/admin/orders');
});

router.post('/orders/:id/reject', async (req, res) => {
  const note = String(req.body.note || 'สลิปไม่ถูกต้อง').slice(0, 200);
  await shop.cancelOrder(Number(req.params.id), note);
  const co = await q.get('SELECT user_id FROM orders WHERE id = ?', Number(req.params.id));
  await notify.add(co.user_id, 'cancelled', `ร้านยกเลิกคำสั่งซื้อ #${Number(req.params.id)}: ${note} ถ้าโอนเงินแล้ว แจ้งปัญหาให้ร้านได้`, `/orders/${Number(req.params.id)}`);
  await audit.log(req, 'order_reject', `order:${Number(req.params.id)}`, note);
  req.flash('ok', `ยกเลิกคำสั่งซื้อ #${req.params.id} แล้ว`);
  back(req, res, '/admin/orders');
});

router.post('/orders/:id/fulfill', async (req, res) => {
  await shop.fulfill(Number(req.params.id));
  await audit.log(req, 'order_fulfill', `order:${Number(req.params.id)}`);
  req.flash('ok', 'ลองส่งโค้ดจากคลังอีกครั้งแล้ว');
  back(req, res, '/admin/orders');
});

router.post('/items/:id/status', async (req, res) => {
  const status = String(req.body.status);
  if (!['processing', 'delivered', 'failed'].includes(status)) throw new shop.ShopError('สถานะไม่ถูกต้อง');
  await shop.setItemStatus(Number(req.params.id), status, String(req.body.note || '').trim().slice(0, 2000) || null);
  await audit.log(req, 'item_status', await itemRef(req.params.id), (shop.ITEM_STATUS[status] || {}).label || status);
  req.flash('ok', 'อัปเดตรายการแล้ว');
  back(req, res, '/admin/orders');
});

router.post('/items/:id/refund', async (req, res) => {
  const note = String(req.body.note || '').trim().slice(0, 200);
  const amount = await shop.refundItem(Number(req.params.id), note);
  await audit.log(req, 'item_refund', await itemRef(req.params.id), `${shop.baht(amount)}${note ? ' · ' + note : ''}`);
  req.flash('ok', `คืนเงิน ${shop.baht(amount)} เข้ากระเป๋าลูกค้าแล้ว`);
  back(req, res, '/admin/orders');
});

// Log reference of an order item = its order (so the order page shows it).
async function itemRef(id) {
  const it = await q.get('SELECT order_id, name FROM order_items WHERE id = ?', Number(id));
  return it ? `order:${it.order_id}` : null;
}

router.get('/slips/:file', (req, res) => storage.send('slips', String(req.params.file), res));

// ---------- wallet top-ups ----------
router.get('/topups', async (req, res) => {
  const show = req.query.f === 'all' ? '1=1' : "t.status = 'verifying'";
  const rows = await q.all(`SELECT t.*, u.name AS customer, u.email FROM topups t JOIN users u ON u.id = t.user_id WHERE ${show} ORDER BY t.id DESC LIMIT 200`);
  res.render('admin/topups', { section: 'topups', rows, f: req.query.f === 'all' ? 'all' : 'verify' });
});
router.post('/topups/:id/approve', async (req, res) => {
  await shop.approveTopup(Number(req.params.id), String(req.body.note || '').slice(0, 200));
  await audit.log(req, 'topup_approve', `topup:${Number(req.params.id)}`);
  req.flash('ok', 'อนุมัติแล้ว ยอดเงินเข้ากระเป๋าลูกค้าแล้ว');
  back(req, res, '/admin/topups');
});
router.post('/topups/:id/reject', async (req, res) => {
  await shop.rejectTopup(Number(req.params.id), String(req.body.note || 'สลิปไม่ถูกต้อง').slice(0, 200));
  await audit.log(req, 'topup_reject', `topup:${Number(req.params.id)}`);
  req.flash('ok', 'ปฏิเสธรายการแล้ว');
  back(req, res, '/admin/topups');
});

// ---------- code stock ----------
router.get('/codes', async (req, res) => {
  const products = await q.all(`SELECT p.*,
      (SELECT COUNT(*) FROM codes c WHERE c.product_id = p.id AND ${shop.codeUsable('c')}) AS "left",
      (SELECT COUNT(*) FROM codes c WHERE c.product_id = p.id AND ${shop.codeExpired('c')}) AS expired,
      (SELECT COUNT(*) FROM codes c JOIN order_items i ON i.id = c.order_item_id JOIN orders o ON o.id = i.order_id
         WHERE c.product_id = p.id AND o.paid_at >= now() - interval '7 days') AS sold7,
      (SELECT COUNT(*) FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.ref_type = 'product' AND i.ref_id = p.id AND o.status = 'paid' AND i.status = 'pending') AS waiting
    FROM products p WHERE p.delivery = 'code' ORDER BY p.kind, p.sort, p.id`);
  const sel = Number(req.query.p) || null;
  const recent = sel ? (await q.all("SELECT id, code_enc, status, expires_on, created_at FROM codes WHERE product_id = ? ORDER BY id DESC LIMIT 100", sel))
    .map((c) => ({ ...c, code: decrypt(c.code_enc) })) : [];
  res.render('admin/codes', { section: 'codes', products, sel, recent, todayTh: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' }) });
});

router.post('/codes', async (req, res) => {
  const productId = Number(req.body.product_id);
  const p = await q.get("SELECT * FROM products WHERE id = ? AND delivery = 'code'", productId);
  if (!p) throw new shop.ShopError('เลือกสินค้า');
  const lines = String(req.body.codes || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) throw new shop.ShopError('วางโค้ดอย่างน้อย 1 บรรทัด');
  const existing = new Set((await q.all('SELECT code_enc FROM codes WHERE product_id = ?', productId)).map((c) => decrypt(c.code_enc)));
  const fresh = [...new Set(lines)].filter((c) => !existing.has(c));
  const expires = /^\d{4}-\d{2}-\d{2}$/.test(req.body.expires_on || '') ? req.body.expires_on : null;
  const todayTh = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' });
  if (expires && expires < todayTh) throw new shop.ShopError('วันหมดอายุที่ใส่ผ่านไปแล้ว โค้ดเหล่านี้จะขายไม่ได้ ตรวจวันที่อีกครั้ง');
  await tx(async () => { for (const c of fresh) await q.run('INSERT INTO codes(product_id, code_enc, expires_on) VALUES (?,?,?)', productId, encrypt(c), expires); });
  // Orders that were waiting for this product get their codes now.
  const waiting = await q.all("SELECT o.id FROM orders o WHERE o.status = 'paid' AND EXISTS (SELECT 1 FROM order_items i WHERE i.order_id = o.id AND i.ref_type = 'product' AND i.ref_id = ? AND i.status = 'pending') ORDER BY o.paid_at", productId);
  for (const o of waiting) await shop.fulfill(o.id);
  const dup = lines.length - fresh.length;
  req.flash('ok', `เพิ่ม ${fresh.length} โค้ดแล้ว` + (dup ? ` (ข้ามโค้ดซ้ำ ${dup})` : '') + (waiting.length ? ` และส่งให้ออเดอร์ที่รออยู่ ${waiting.length} รายการ` : ''));
  res.redirect(`/admin/codes?p=${productId}`);
});

router.post('/codes/:id/delete', async (req, res) => {
  const r = await q.run("DELETE FROM codes WHERE id = ? AND status = 'available'", Number(req.params.id));
  req.flash(r.changes ? 'ok' : 'error', r.changes ? 'ลบโค้ดแล้ว' : 'ลบได้เฉพาะโค้ดที่ยังไม่ขาย');
  back(req, res, '/admin/codes');
});

// ---------- game ID listings ----------
router.get('/listings', async (req, res) => {
  const rows = (await q.all('SELECT l.*, g.name AS game_name, g.short FROM listings l JOIN games g ON g.id = l.game_id ORDER BY l.id DESC'))
    .map((l) => ({ ...l, images: JSON.parse(l.images) }));
  res.render('admin/listings', { section: 'listings', rows });
});

async function listingForm(res, l) {
  res.render('admin/listing-form', {
    section: 'listings',
    games: await q.all('SELECT * FROM games ORDER BY sort'),
    l: l ? { ...l, specs: JSON.parse(l.specs), images: JSON.parse(l.images), cred: decrypt(l.cred_enc) } : { specs: [], images: [], status: 'draft', cred: '' },
  });
}
router.get('/listings/new', (req, res) => listingForm(res, null));
router.get('/listings/:id', async (req, res) => {
  const l = await q.get('SELECT * FROM listings WHERE id = ?', Number(req.params.id));
  if (!l) return res.redirect('/admin/listings');
  await listingForm(res, l);
});

router.post(['/listings/new', '/listings/:id'], listingUpload.array('images', 8), afterUpload, async (req, res) => {
  const id = req.params.id ? Number(req.params.id) : null;
  const old = id ? await q.get('SELECT * FROM listings WHERE id = ?', id) : null;
  if (id && !old) throw new shop.ShopError('ไม่พบไอดีนี้');
  const b = req.body;
  if (!text(b.title, 120)) throw new shop.ShopError('กรอกชื่อไอดี');
  const price = parsePrice(b.price);
  if (!(await q.get('SELECT id FROM games WHERE id = ?', Number(b.game_id)))) throw new shop.ShopError('เลือกเกมของไอดีนี้');
  const specs = String(b.specs || '').split(/\r?\n/).map((s) => s.split(/[:：]/)).filter((p) => p.length >= 2 && p[0].trim())
    .map((p) => [p[0].trim(), p.slice(1).join(':').trim()]);
  let images = old ? JSON.parse(old.images) : [];
  const remove = [].concat(b.remove_image || []);
  const removed = images.filter((src) => remove.includes(src));
  images = images.filter((src) => !remove.includes(src));
  const room = Math.max(0, 12 - images.length);
  for (const f of (req.files || []).slice(0, room)) images.push('/uploads/listings/' + await saveImage('listings', f));
  let status = ['draft', 'active', 'hidden'].includes(b.status) ? b.status : 'draft';
  if (old && ['reserved', 'sold'].includes(old.status)) status = old.status; // never re-list a sold/reserved ID by editing
  const vals = [Number(b.game_id), String(b.title).slice(0, 120), String(b.subtitle || '').slice(0, 160), JSON.stringify(specs), String(b.description || '').slice(0, 4000),
    String(b.tags || '').slice(0, 200), price, parseCost(b.cost), JSON.stringify(images.slice(0, 12)), b.cred ? encrypt(String(b.cred)) : (old ? old.cred_enc : null), status];
  const f = listingsLib.facets(specs);
  if (old) {
    await q.run('UPDATE listings SET game_id=?, title=?, subtitle=?, specs=?, description=?, tags=?, price=?, cost=?, images=?, cred_enc=?, status=?, rank_name=?, skins=?, heroes=? WHERE id = ?', ...vals, f.rank, f.skins, f.heroes, id);
  } else {
    await q.run('INSERT INTO listings(game_id, title, subtitle, specs, description, tags, price, cost, images, cred_enc, status, rank_name, skins, heroes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', ...vals, f.rank, f.skins, f.heroes);
  }
  await storage.remove('listings', removed.map((src) => path.basename(src)));
  if (status === 'active' && !(b.cred || (old && old.cred_enc))) req.flash('error', 'บันทึกแล้ว แต่ยังไม่ได้ใส่ข้อมูลล็อกอิน ผู้ซื้อจะได้รับข้อความให้ติดต่อแอดมินแทน');
  else savedMsg(req, 'บันทึกไอดีแล้ว', price, vals[7]);
  res.redirect('/admin/listings');
});

router.post('/listings/:id/status', async (req, res) => {
  const status = String(req.body.status);
  if (!['draft', 'active', 'hidden'].includes(status)) throw new shop.ShopError('สถานะไม่ถูกต้อง');
  const r = await q.run("UPDATE listings SET status = ? WHERE id = ? AND status NOT IN ('reserved','sold')", status, Number(req.params.id));
  req.flash(r.changes ? 'ok' : 'error', r.changes ? 'อัปเดตแล้ว' : 'ไอดีที่ถูกจองหรือขายแล้วเปลี่ยนสถานะไม่ได้');
  back(req, res, '/admin/listings');
});

// ---------- catalog: games, packages, products ----------
router.get('/catalog', async (req, res) => {
  const [games, packages] = await Promise.all([q.all('SELECT * FROM games ORDER BY sort, id'), q.all('SELECT * FROM packages ORDER BY sort, id')]);
  games.forEach((g) => { g.packages = packages.filter((p) => p.game_id === g.id); });
  const products = await q.all('SELECT * FROM products ORDER BY kind, sort, id');
  res.render('admin/catalog', { section: 'catalog', games, products, open: Number(req.query.g) || null });
});

router.post('/games', async (req, res) => {
  const b = req.body;
  const slug = String(b.slug || b.name || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!text(b.name, 60) || !slug || !text(b.unit, 30)) throw new shop.ShopError('กรอกชื่อเกม ชื่อ URL (ภาษาอังกฤษ) และหน่วย');
  if (await q.get('SELECT id FROM games WHERE slug = ?', slug)) throw new shop.ShopError(`ชื่อ URL "${slug}" มีเกมอื่นใช้แล้ว ตั้งชื่ออื่น`);
  const id = await q.insert('INSERT INTO games(slug, name, short, unit, uid_label, needs_server, sort) VALUES (?,?,?,?,?,?, (SELECT COALESCE(MAX(sort),0)+1 FROM games))',
    slug, String(b.name).trim(), String(b.short || b.name).trim().slice(0, 3).toUpperCase(), String(b.unit).trim(), String(b.uid_label || 'UID').trim(), b.needs_server ? 1 : 0);
  req.flash('ok', 'เพิ่มเกมแล้ว เพิ่มแพ็กเกจต่อได้เลย');
  res.redirect(`/admin/catalog?g=${id}#game-${id}`);
});

router.post('/games/:id', async (req, res) => {
  const b = req.body;
  if (!(await q.get('SELECT id FROM games WHERE id = ?', Number(req.params.id)))) throw new shop.ShopError('ไม่พบเกมนี้');
  if (!text(b.name, 60)) throw new shop.ShopError('ชื่อเกมห้ามว่าง');
  if (!text(b.unit, 30)) throw new shop.ShopError('หน่วยห้ามว่าง เช่น เพชร คูปอง');
  b.short = text(b.short, 3) || text(b.name, 3);
  b.uid_label = text(b.uid_label, 40) || 'UID';
  await q.run('UPDATE games SET name=?, short=?, unit=?, uid_label=?, needs_server=?, active=? WHERE id = ?',
    String(b.name).trim(), String(b.short).trim().slice(0, 3).toUpperCase(), String(b.unit).trim(), String(b.uid_label).trim(), b.needs_server ? 1 : 0, b.active ? 1 : 0, Number(req.params.id));
  req.flash('ok', 'บันทึกเกมแล้ว');
  res.redirect(`/admin/catalog?g=${req.params.id}#game-${req.params.id}`);
});

router.post('/packages', async (req, res) => {
  if (!text(req.body.label, 60)) throw new shop.ShopError('กรอกจำนวน/ชื่อแพ็กเกจ');
  const price = parsePrice(req.body.price);
  const gid = Number(req.body.game_id);
  if (!(await q.get('SELECT id FROM games WHERE id = ?', gid))) throw new shop.ShopError('ไม่พบเกมนี้ โหลดหน้าใหม่แล้วลองอีกครั้ง');
  const cost = parseCost(req.body.cost);
  await q.run('INSERT INTO packages(game_id, label, price, cost, sort) VALUES (?,?,?,?, (SELECT COALESCE(MAX(sort),0)+1 FROM packages WHERE game_id = ?))', gid, String(req.body.label).trim(), price, cost, gid);
  savedMsg(req, 'เพิ่มแพ็กเกจแล้ว', price, cost);
  res.redirect(`/admin/catalog?g=${gid}#game-${gid}`);
});

router.post('/packages/:id', async (req, res) => {
  const pkg = await q.get('SELECT * FROM packages WHERE id = ?', Number(req.params.id));
  if (!pkg) throw new shop.ShopError('ไม่พบแพ็กเกจ');
  if (!text(req.body.label, 60)) throw new shop.ShopError('ชื่อแพ็กเกจห้ามว่าง');
  const price = parsePrice(req.body.price);
  const cost = parseCost(req.body.cost);
  await q.run('UPDATE packages SET label = ?, price = ?, cost = ?, active = ? WHERE id = ?', String(req.body.label).trim(), price, cost, req.body.active ? 1 : 0, pkg.id);
  savedMsg(req, 'บันทึกแพ็กเกจแล้ว', price, cost);
  res.redirect(`/admin/catalog?g=${pkg.game_id}#game-${pkg.game_id}`);
});

function productVals(b) {
  if (!text(b.title, 120)) throw new shop.ShopError('กรอกชื่อสินค้า');
  const price = parsePrice(b.price);
  if (!['item', 'stream', 'card'].includes(b.kind)) throw new shop.ShopError('เลือกหมวดสินค้า');
  if (!['code', 'manual'].includes(b.delivery)) throw new shop.ShopError('เลือกวิธีส่งของ');
  return [b.kind, String(b.title).trim(), String(b.subtitle || '').trim(), String(b.short || b.title).trim().slice(0, 3).toUpperCase(),
    String(b.tag || '').trim(), price, parseCost(b.cost), b.delivery, b.delivery === 'manual' ? (String(b.target_label || '').trim() || null) : null];
}
router.post('/products', async (req, res) => {
  const vals = productVals(req.body);
  await q.run('INSERT INTO products(kind, title, subtitle, short, tag, price, cost, delivery, target_label, sort) VALUES (?,?,?,?,?,?,?,?,?, (SELECT COALESCE(MAX(sort),0)+1 FROM products))', ...vals);
  savedMsg(req, 'เพิ่มสินค้าแล้ว', vals[5], vals[6]);
  res.redirect('/admin/catalog#products');
});
router.post('/products/:id', async (req, res) => {
  if (!(await q.get('SELECT id FROM products WHERE id = ?', Number(req.params.id)))) throw new shop.ShopError('ไม่พบสินค้านี้');
  const vals = productVals(req.body);
  await q.run('UPDATE products SET kind=?, title=?, subtitle=?, short=?, tag=?, price=?, cost=?, delivery=?, target_label=?, active=? WHERE id = ?', ...vals, req.body.active ? 1 : 0, Number(req.params.id));
  savedMsg(req, 'บันทึกสินค้าแล้ว', vals[5], vals[6]);
  res.redirect('/admin/catalog#product-' + req.params.id);
});

// ---------- coupons ----------
router.get('/coupons', async (req, res) => res.render('admin/coupons', { section: 'coupons', rows: await q.all('SELECT * FROM coupons WHERE user_id IS NULL ORDER BY active DESC, code') }));
router.post('/coupons', async (req, res) => {
  const b = req.body;
  const code = String(b.code || '').trim().toUpperCase();
  const percent = Number(b.percent);
  if (!/^[A-Z0-9_-]{3,30}$/.test(code)) throw new shop.ShopError('โค้ดใช้ A-Z, 0-9 ยาว 3–30 ตัว');
  if (!(Number.isInteger(percent) && percent >= 1 && percent <= 90)) throw new shop.ShopError('ส่วนลดต้องเป็นจำนวนเต็ม 1–90% (ถ้าจะแจกเงินฟรี ใช้ "โค้ดเงินสด" แทน)');
  const cap = text(b.max_discount, 20) ? parsePrice(b.max_discount, 'ส่วนลดสูงสุด') : null;
  let min = 0;
  if (text(b.min_total, 20)) {
    min = parseBaht(b.min_total);
    if (!Number.isFinite(min) || min > MAX_PRICE) throw new shop.ShopError('ยอดขั้นต่ำไม่ถูกต้อง');
  }
  let maxUses = null;
  if (text(b.max_uses, 10)) {
    maxUses = Number(b.max_uses);
    if (!(Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 1000000)) throw new shop.ShopError('จำนวนครั้งที่ใช้ได้ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป หรือเว้นว่าง = ไม่จำกัด');
  }
  const expires = /^\d{4}-\d{2}-\d{2}$/.test(b.expires_at || '') ? b.expires_at : null;
  if (expires && expires < new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Bangkok' })) throw new shop.ShopError('วันหมดอายุผ่านไปแล้ว เลือกวันนี้หรือวันถัดไป');
  const existing = await q.get('SELECT user_id FROM coupons WHERE code = ?', code);
  if (existing && existing.user_id != null) throw new shop.ShopError('โค้ดนี้เป็นคูปองส่วนตัวของลูกค้า (จากกงล้อ) ตั้งชื่ออื่น');
  await q.run('INSERT INTO coupons(code, percent, max_discount, min_total, max_uses, expires_at) VALUES (?,?,?,?,?,?) ON CONFLICT(code) DO UPDATE SET percent=excluded.percent, max_discount=excluded.max_discount, min_total=excluded.min_total, max_uses=excluded.max_uses, expires_at=excluded.expires_at, active=1',
    code, percent, cap, min, maxUses, expires);
  req.flash('ok', existing ? `แก้ไขโค้ด ${code} แล้ว (ยอดที่ใช้ไปแล้วยังนับต่อ)` : `บันทึกโค้ด ${code} แล้ว`);
  res.redirect('/admin/coupons');
});
router.post('/coupons/:code/toggle', async (req, res) => {
  const c = await q.get('SELECT * FROM coupons WHERE code = ? AND user_id IS NULL', req.params.code);
  if (!c) throw new shop.ShopError('ไม่พบโค้ดนี้');
  await q.run('UPDATE coupons SET active = 1 - active WHERE code = ?', c.code);
  req.flash('ok', c.active ? `ปิดโค้ด ${c.code} แล้ว ลูกค้าใช้ไม่ได้จนกว่าจะเปิดอีกครั้ง` : `เปิดโค้ด ${c.code} แล้ว`);
  res.redirect('/admin/coupons');
});
router.post('/coupons/:code/delete', async (req, res) => {
  const c = await q.get('SELECT * FROM coupons WHERE code = ? AND user_id IS NULL', req.params.code);
  if (!c) throw new shop.ShopError('ไม่พบโค้ดนี้');
  if (c.uses > 0 || (await q.get('SELECT id FROM orders WHERE coupon = ? LIMIT 1', c.code))) {
    throw new shop.ShopError(`โค้ด ${c.code} มีคนใช้ไปแล้ว ลบไม่ได้ (ต้องเก็บไว้ในรายงาน) กด "ปิดโค้ด" แทน`);
  }
  await q.run('DELETE FROM coupons WHERE code = ?', c.code);
  req.flash('ok', `ลบโค้ด ${c.code} แล้ว`);
  res.redirect('/admin/coupons');
});

// ---------- customers ----------
router.get('/users', async (req, res) => {
  const term = String(req.query.q || '').trim();
  const like = `%${term}%`;
  const rows = await q.all(`SELECT u.*, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id AND o.status IN ('paid','completed')) AS orders,
      (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.user_id = u.id AND o.status IN ('paid','completed')) AS paid_sum
    FROM users u ${term ? 'WHERE u.email ILIKE ? OR u.name ILIKE ? OR u.phone ILIKE ?' : ''} ORDER BY u.id DESC LIMIT 200`, ...(term ? [like, like, like] : []));
  res.render('admin/users', { section: 'users', rows, term, tierOf: require('../lib/members').tierOf });
});
router.post('/users/:id/balance', async (req, res) => {
  const sign = req.body.dir === 'minus' ? -1 : 1;
  const amount = parseBaht(req.body.amount);
  const note = String(req.body.note || '').trim().slice(0, 200);
  if (!Number.isFinite(amount) || amount <= 0) throw new shop.ShopError('ระบุจำนวนเงิน');
  if (!note) throw new shop.ShopError('ระบุเหตุผลการปรับยอด');
  await tx(async () => {
    const u = await q.get('SELECT balance FROM users WHERE id = ?', Number(req.params.id));
    if (!u) throw new shop.ShopError('ไม่พบลูกค้า');
    if (sign < 0 && u.balance < amount) throw new shop.ShopError('ยอดคงเหลือไม่พอให้หัก');
    await q.run('UPDATE users SET balance = balance + ? WHERE id = ?', sign * amount, Number(req.params.id));
    await q.run("INSERT INTO wallet_tx(user_id, amount, kind, ref, note) VALUES (?,?, 'adjust', ?, ?)", Number(req.params.id), sign * amount, 'admin:' + req.user.id, note);
  });
  await notify.add(Number(req.params.id), 'balance', `ร้าน${sign < 0 ? 'หัก' : 'เพิ่ม'}ยอดเงิน ${shop.baht(amount)} ${sign < 0 ? 'จาก' : 'เข้า'}กระเป๋า: ${note}`, '/wallet');
  await audit.log(req, 'balance', `user:${Number(req.params.id)}`, `${sign < 0 ? '-' : '+'}${shop.baht(amount)} · ${note}`);
  req.flash('ok', 'ปรับยอดเงินแล้ว');
  back(req, res, '/admin/users');
});

// ---------- sales reports ----------
router.get('/reports', async (req, res) => {
  const range = reports.resolveRange(req.query);
  res.render('admin/reports', { section: 'reports', presets: reports.PRESETS, ...(await reports.report(range)) });
});

router.get('/reports.csv', async (req, res) => {
  const { from, to } = reports.resolveRange(req.query);
  const cell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const money = (v) => (v == null ? '' : (v / 100).toFixed(2));
  const head = ['วันที่', 'คำสั่งซื้อ', 'สินค้า', 'หมวด', 'จำนวน', 'ชำระผ่าน', 'สถานะ', 'ยอดขาย', 'ต้นทุน', 'กำไร'];
  const rows = (await reports.csvRows(from, to)).map((r) => {
    const refunded = r.status === 'cancelled';
    return [r.day, r.order_id, r.title, reviewsLib.KIND_LABEL[r.kind] || r.kind, r.qty, r.method === 'wallet' ? 'ยอดเงินในเว็บ' : 'PromptPay',
      refunded ? 'คืนเงินแล้ว' : 'ขายแล้ว', money(refunded ? 0 : r.net), money(refunded ? null : r.cost_total),
      money(refunded || r.cost_total == null ? null : r.net - r.cost_total)];
  });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="sales-${from}_${to}.csv"`);
  res.send('\uFEFF' + [head, ...rows].map((r) => r.map(cell).join(',')).join('\r\n'));
});

// ---------- reviews ----------
const REVIEW_FILTERS = [
  { id: 'todo', label: 'คะแนนต่ำ ยังไม่ตอบ', where: "r.status = 'visible' AND r.rating <= 2 AND r.reply IS NULL" },
  { id: 'all', label: 'ทั้งหมด', where: '1=1' },
  { id: 'noreply', label: 'ยังไม่ตอบ', where: 'r.reply IS NULL' },
  { id: 'hidden', label: 'ซ่อนอยู่', where: "r.status = 'hidden'" },
];
router.get('/reviews', async (req, res) => {
  const f = REVIEW_FILTERS.find((x) => x.id === req.query.f) || (res.locals.counts.reviews ? REVIEW_FILTERS[0] : REVIEW_FILTERS[1]);
  const rows = (await q.all(`SELECT r.*, u.name, u.email, i.order_id FROM reviews r JOIN users u ON u.id = r.user_id JOIN order_items i ON i.id = r.order_item_id
                      WHERE ${f.where} ORDER BY r.id DESC LIMIT 200`)).map((r) => ({ ...r, kindLabel: reviewsLib.KIND_LABEL[r.kind] || '' }));
  res.render('admin/reviews', { section: 'reviews', filters: REVIEW_FILTERS, f: f.id, rows, stats: await reviewsLib.shopStats() });
});
router.post('/reviews/:id', async (req, res) => {
  const r = await q.get('SELECT * FROM reviews WHERE id = ?', Number(req.params.id));
  if (!r) throw new shop.ShopError('ไม่พบรีวิว');
  if (req.body.status) {
    const status = req.body.status === 'hidden' ? 'hidden' : 'visible';
    await q.run('UPDATE reviews SET status = ? WHERE id = ?', status, r.id);
    req.flash('ok', status === 'hidden' ? 'ซ่อนรีวิวแล้ว ลูกค้าคนอื่นจะไม่เห็น' : 'แสดงรีวิวแล้ว');
  } else {
    const reply = String(req.body.reply || '').trim().slice(0, 500);
    await q.run('UPDATE reviews SET reply = ? WHERE id = ?', reply || null, r.id);
    req.flash('ok', reply ? 'ตอบกลับรีวิวแล้ว' : 'ลบคำตอบแล้ว');
  }
  back(req, res, '/admin/reviews');
});

// ---------- settings ----------
const SETTINGS = ['shop_name', 'promptpay_id', 'promptpay_name', 'contact_line', 'contact_hours'];
router.get('/settings', async (req, res) => {
  const s = Object.fromEntries(SETTINGS.map((k) => [k, getSetting(k)]));
  res.render('admin/settings', { section: 'settings', s });
});
router.post('/settings', async (req, res) => {
  const pp = String(req.body.promptpay_id || '').replace(/\D/g, '');
  if (pp && !normalizeTarget(pp)) throw new shop.ShopError('PromptPay ID ต้องเป็นเบอร์มือถือ 10 หลัก เลขบัตร/เลขผู้เสียภาษี 13 หลัก หรือ e-Wallet 15 หลัก');
  if (!text(req.body.shop_name, 60)) throw new shop.ShopError('ชื่อร้านห้ามว่าง');
  for (const k of SETTINGS) await setSetting(k, k === 'promptpay_id' ? pp : String(req.body[k] || '').trim().slice(0, 120));
  req.flash('ok', 'บันทึกการตั้งค่าแล้ว');
  res.redirect('/admin/settings');
});

module.exports = router;
