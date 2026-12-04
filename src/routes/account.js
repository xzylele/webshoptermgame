'use strict';
// Sign-in, orders, payment pages and the wallet.
const bcrypt = require('bcryptjs');
const { q, getSetting } = require('../db');
const shop = require('../lib/shop');
const reviews = require('../lib/reviews');
const { qrDataUrl } = require('../lib/promptpay');
const { wrap, asyncRouter, requireUser, imageUpload, saveImage, parseBaht } = require('../lib/web');
const storage = require('../lib/storage');
const members = require('../lib/members');
const gifts = require('../lib/gifts');
const saved = require('../lib/saved');

const router = asyncRouter();
const slipUpload = imageUpload();

// ---------- login rate limit (per IP + email) ----------
const attempts = new Map();
function tooMany(key) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60000);
  attempts.set(key, a);
  return a.length >= 8;
}
function noteFail(key) { attempts.set(key, [...(attempts.get(key) || []), Date.now()]); }

function signIn(req, userId, cb) {
  const back = req.session.returnTo;
  req.session.regenerate((err) => {
    if (err) return cb(err);
    req.session.userId = userId;
    cb(null, back && back.startsWith('/') && !back.startsWith('//') ? back : '/');
  });
}

router.get('/login', async (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('auth', { mode: 'login', values: {} });
});

router.post('/login', async (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const key = req.ip + '|' + email;
  if (tooMany(key)) return res.status(429).render('auth', { mode: 'login', values: { email }, error: 'ลองหลายครั้งเกินไป รอ 15 นาทีแล้วลองใหม่' });
  const u = await q.get('SELECT * FROM users WHERE lower(email) = ?', email);
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    noteFail(key);
    return res.status(401).render('auth', { mode: 'login', values: { email }, error: 'อีเมลหรือรหัสผ่านไม่ถูกต้อง' });
  }
  attempts.delete(key);
  signIn(req, u.id, (err, to) => {
    if (err) return next(err);
    if (req.body.remember !== 'on') req.session.cookie.expires = false;
    res.redirect((u.role === 'admin' || u.role === 'staff') && to === '/' ? '/admin' : to);
  });
});

router.get('/register', async (req, res) => {
  if (req.user) return res.redirect('/');
  res.render('auth', { mode: 'register', values: {} });
});

router.post('/register', async (req, res, next) => {
  const values = {
    name: String(req.body.name || '').trim().slice(0, 60),
    email: String(req.body.email || '').trim().toLowerCase().slice(0, 120),
    phone: String(req.body.phone || '').replace(/[^\d+]/g, '').slice(0, 15),
  };
  const pw = String(req.body.password || '');
  let error = null;
  if (!values.name) error = 'กรอกชื่อที่แสดง';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) error = 'อีเมลไม่ถูกต้อง';
  else if (pw.length < 8) error = 'รหัสผ่านต้องยาวอย่างน้อย 8 ตัวอักษร';
  else if (req.body.accept !== 'on') error = 'กรุณายอมรับเงื่อนไขการใช้งาน';
  else if (await q.get('SELECT id FROM users WHERE lower(email) = ?', values.email)) error = 'อีเมลนี้สมัครไว้แล้ว ลองเข้าสู่ระบบ';
  if (error) return res.status(400).render('auth', { mode: 'register', values, error });
  const id = await q.insert('INSERT INTO users(email, name, phone, password_hash) VALUES (?,?,?,?)', values.email, values.name, values.phone || null, bcrypt.hashSync(pw, 10));
  signIn(req, id, (err, to) => {
    if (err) return next(err);
    req.flash('ok', 'สมัครสมาชิกเรียบร้อย ยินดีต้อนรับ!');
    res.redirect(to);
  });
});

router.post('/logout', async (req, res) => {
  req.session.destroy(() => res.redirect('/'));
});

// ---------- account ----------
// ---------- bell notifications ----------
router.get('/notifications', requireUser, async (req, res) => {
  const notify = require('../lib/notify');
  const rows = await notify.list(req.user.id, 50);
  if (req.user.notif_unread) await notify.markAllRead(req.user.id);
  req.user.notif_unread = 0; // the bell in the navbar shows no number on this page
  res.render('notifications', { nav: 'notifications', rows, KINDS: notify.KINDS });
});

router.get('/account', requireUser, async (req, res) => {
  const pointsTx = await q.all('SELECT * FROM points_tx WHERE user_id = ? ORDER BY id DESC LIMIT 20', req.user.id);
  res.render('account', { nav: 'account', tier: members.tierOf(req.user.spent), tiers: members.tiers(), pc: members.pointsConfig(), pointsTx, savedList: await saved.listWithNames(req.user.id) });
});

// saved game UIDs: rename / forget
router.post('/saved-uids/:id', requireUser, async (req, res) => {
  await q.run('UPDATE saved_targets SET nickname = ? WHERE id = ? AND user_id = ?', String(req.body.nickname || '').trim().slice(0, 30), Number(req.params.id), req.user.id);
  req.flash('ok', 'บันทึกชื่อเรียกแล้ว');
  res.redirect('/account#saved-uids');
});
router.post('/saved-uids/:id/delete', requireUser, async (req, res) => {
  await q.run('DELETE FROM saved_targets WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  req.flash('ok', 'ลบ UID ที่บันทึกไว้แล้ว');
  res.redirect(req.get('referer') || '/account#saved-uids');
});

router.post('/account', requireUser, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 60);
  const phone = String(req.body.phone || '').replace(/[^\d+]/g, '').slice(0, 15);
  if (!name) throw new shop.ShopError('กรอกชื่อที่แสดง');
  await q.run('UPDATE users SET name = ?, phone = ? WHERE id = ?', name, phone || null, req.user.id);
  req.flash('ok', 'บันทึกข้อมูลแล้ว');
  res.redirect('/account');
});

router.post('/account/password', requireUser, async (req, res) => {
  const u = await q.get('SELECT password_hash FROM users WHERE id = ?', req.user.id);
  if (!bcrypt.compareSync(String(req.body.current || ''), u.password_hash)) throw new shop.ShopError('รหัสผ่านปัจจุบันไม่ถูกต้อง');
  const pw = String(req.body.password || '');
  if (pw.length < 8) throw new shop.ShopError('รหัสผ่านใหม่ต้องยาวอย่างน้อย 8 ตัวอักษร');
  await q.run('UPDATE users SET password_hash = ? WHERE id = ?', bcrypt.hashSync(pw, 10), req.user.id);
  await q.run('DELETE FROM sessions WHERE sid != ? AND sess LIKE ?', req.sessionID, `%"userId":${req.user.id}%`);
  req.flash('ok', 'เปลี่ยนรหัสผ่านแล้ว');
  res.redirect('/account');
});

// ---------- orders ----------
async function ownOrder(req) {
  const o = await q.get('SELECT * FROM orders WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!o) {
    const e = new shop.ShopError('ไม่พบคำสั่งซื้อนี้');
    throw e;
  }
  return o;
}

const FILTERS = [
  { id: 'all', label: 'ทั้งหมด' },
  { id: 'wait', label: 'รอชำระเงิน', statuses: ['pending_payment', 'verifying'] },
  { id: 'run', label: 'กำลังดำเนินการ', statuses: ['paid'] },
  { id: 'ok', label: 'สำเร็จ', statuses: ['completed'] },
  { id: 'off', label: 'ยกเลิก/คืนเงิน', statuses: ['cancelled', 'refunded'] },
];

router.get('/orders', requireUser, async (req, res) => {
  const f = FILTERS.find((x) => x.id === req.query.f) || FILTERS[0];
  const rows = f.statuses
    ? await q.all(`SELECT * FROM orders WHERE user_id = ? AND status IN (${f.statuses.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 100`, req.user.id, ...f.statuses)
    : await q.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 100', req.user.id);
  const open = Number(req.query.open) || (rows[0] && rows[0].id);
  const orders = await shop.orderViews(rows, { reveal: true });
  const myReviews = await reviews.forItems(orders.flatMap((o) => o.items.map((i) => i.id)));
  const tks = await q.all('SELECT DISTINCT ON (order_id) id, order_id, status FROM tickets WHERE user_id = ? AND order_id IS NOT NULL ORDER BY order_id, id DESC', req.user.id);
  const orderTickets = new Map(tks.map((t) => [t.order_id, t]));
  // "ซื้ออะไรต่อดี": from what this customer bought lately
  const recent = orders.filter((o) => ['paid', 'completed'].includes(o.status)).slice(0, 3)
    .flatMap((o) => o.items.map((i) => ({ refType: i.ref_type, refId: i.ref_id })));
  const suggest = orders.length ? await require('../lib/recommend').alsoBought(recent, { userId: req.user.id, limit: 4 }) : [];
  res.render('orders', { nav: 'orders', filters: FILTERS, f: f.id, orders, open, myReviews, orderTickets, reviewOpen: Number(req.query.review) || null, suggest });
});

router.post('/orders/items/:id/review', requireUser, async (req, res) => {
  const itemId = Number(req.params.id);
  await reviews.saveReview(req.user.id, itemId, req.body.rating, req.body.comment);
  const orderId = (await q.get('SELECT order_id FROM order_items WHERE id = ?', itemId)).order_id;
  req.flash('ok', 'ขอบคุณสำหรับรีวิว');
  res.redirect(`/orders?open=${orderId}#order-${orderId}`);
});

router.get('/orders/:id', requireUser, async (req, res) => {
  const o = await ownOrder(req);
  if (o.status === 'pending_payment' && o.method === 'promptpay') return res.redirect(`/orders/${o.id}/pay`);
  res.redirect(`/orders?open=${o.id}#order-${o.id}`);
});

router.get('/orders/:id/pay', requireUser, wrap(async (req, res) => {
  const o = await shop.orderView(await ownOrder(req));
  if (!['pending_payment', 'verifying'].includes(o.status)) return res.redirect(`/orders?open=${o.id}#order-${o.id}`);
  const ppId = getSetting('promptpay_id');
  const qr = ppId ? await qrDataUrl(ppId, o.total) : null;
  res.render('pay', { o, qr, ppName: getSetting('promptpay_name'), kind: 'order', action: `/orders/${o.id}`, amount: o.total, expiresAt: o.expires_at });
}));

router.post('/orders/:id/slip', requireUser, slipUpload.single('slip'), (req, res, next) => req.app.locals.csrfCheck(req, res, next), async (req, res) => {
  const o = await ownOrder(req);
  if (!req.file) throw new shop.ShopError('แนบรูปสลิปก่อนส่ง');
  if (!['pending_payment', 'verifying'].includes(o.status)) throw new shop.ShopError('คำสั่งซื้อนี้ไม่ได้รอชำระเงินแล้ว');
  const file = await saveImage('slips', req.file);
  const r = await q.run("UPDATE orders SET status = 'verifying', slip_path = ?, expires_at = NULL WHERE id = ? AND status IN ('pending_payment','verifying')", file, o.id);
  if (!r.changes) {
    await storage.remove('slips', file);
    throw new shop.ShopError('คำสั่งซื้อนี้ไม่ได้รอชำระเงินแล้ว');
  }
  if (o.slip_path) await storage.remove('slips', o.slip_path);
  req.flash('ok', 'ส่งสลิปแล้ว แอดมินจะตรวจสอบและส่งของให้เร็วที่สุด');
  res.redirect(`/orders/${o.id}/pay`);
});

router.post('/orders/:id/cancel', requireUser, async (req, res) => {
  const o = await ownOrder(req);
  if (o.status !== 'pending_payment') throw new shop.ShopError('ส่งสลิปแล้ว ยกเลิกเองไม่ได้ ติดต่อแอดมิน');
  await shop.cancelOrder(o.id, 'ลูกค้ายกเลิกเอง');
  req.flash('ok', `ยกเลิกคำสั่งซื้อ #${o.id} แล้ว`);
  res.redirect('/orders');
});

// ---------- wallet ----------
router.get('/wallet', requireUser, async (req, res) => {
  const tx = await q.all('SELECT * FROM wallet_tx WHERE user_id = ? ORDER BY id DESC LIMIT 50', req.user.id);
  const pending = await q.all("SELECT * FROM topups WHERE user_id = ? AND status IN ('pending_payment','verifying') ORDER BY id DESC", req.user.id);
  res.render('wallet', { nav: 'wallet', tx, pending, presets: [100, 300, 500, 1000, 2000, 5000] });
});

// Gift code (cash voucher) → wallet balance.
router.post('/wallet/redeem', requireUser, async (req, res) => {
  if (gifts.tooManyTries(req.user.id)) throw new shop.ShopError('กรอกโค้ดผิดหลายครั้งเกินไป รอสัก 10 นาทีแล้วลองใหม่');
  let amount;
  try {
    amount = await gifts.redeem(req.user.id, req.body.code);
  } catch (e) {
    if (e instanceof gifts.GiftError) gifts.noteFailure(req.user.id);
    throw e;
  }
  gifts.clearFailures(req.user.id);
  req.flash('ok', `เติมเงิน ${shop.baht(amount)} เข้ากระเป๋าแล้ว`);
  res.redirect('/wallet');
});

router.post('/wallet/topup', requireUser, async (req, res) => {
  const amount = parseBaht(req.body.custom || req.body.amount);
  if (!Number.isFinite(amount)) throw new shop.ShopError('ระบุจำนวนเงิน');
  const id = await shop.createTopup(req.user.id, amount);
  res.redirect(`/wallet/topup/${id}`);
});

async function ownTopup(req) {
  const t = await q.get('SELECT * FROM topups WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!t) throw new shop.ShopError('ไม่พบรายการเติมเงินนี้');
  return t;
}

router.get('/wallet/topup/:id', requireUser, wrap(async (req, res) => {
  const t = await ownTopup(req);
  if (!['pending_payment', 'verifying'].includes(t.status)) return res.redirect('/wallet');
  const ppId = getSetting('promptpay_id');
  const qr = ppId ? await qrDataUrl(ppId, t.amount) : null;
  res.render('pay', { o: { ...t, items: [] }, qr, ppName: getSetting('promptpay_name'), kind: 'topup', action: `/wallet/topup/${t.id}`, amount: t.amount, expiresAt: null });
}));

router.post('/wallet/topup/:id/slip', requireUser, slipUpload.single('slip'), (req, res, next) => req.app.locals.csrfCheck(req, res, next), async (req, res) => {
  const t = await ownTopup(req);
  if (!req.file) throw new shop.ShopError('แนบรูปสลิปก่อนส่ง');
  if (!['pending_payment', 'verifying'].includes(t.status)) throw new shop.ShopError('รายการนี้ปิดไปแล้ว');
  const file = await saveImage('slips', req.file);
  const r = await q.run("UPDATE topups SET status = 'verifying', slip_path = ? WHERE id = ? AND status IN ('pending_payment','verifying')", file, t.id);
  if (!r.changes) {
    await storage.remove('slips', file);
    throw new shop.ShopError('รายการนี้ปิดไปแล้ว');
  }
  if (t.slip_path) await storage.remove('slips', t.slip_path);
  req.flash('ok', 'ส่งสลิปแล้ว ยอดเงินจะเข้ากระเป๋าเมื่อแอดมินตรวจสอบ');
  res.redirect(`/wallet/topup/${t.id}`);
});

router.post('/wallet/topup/:id/cancel', requireUser, async (req, res) => {
  const t = await ownTopup(req);
  await q.run("UPDATE topups SET status = 'cancelled' WHERE id = ? AND status = 'pending_payment'", t.id);
  res.redirect('/wallet');
});

module.exports = router;
