'use strict';
// Customer side of problem reports: /support (list), /support/new, /support/:id (conversation).
const { q } = require('../db');
const shop = require('../lib/shop');
const tickets = require('../lib/tickets');
const storage = require('../lib/storage');
const { asyncRouter, requireUser, imageUpload, saveImage, isStaff } = require('../lib/web');

const router = asyncRouter();
const upload = imageUpload();
const csrfAfterUpload = (req, res, next) => req.app.locals.csrfCheck(req, res, next);

// Runs fn with the attached picture saved; deletes the picture again if fn fails.
async function withImage(req, fn) {
  const image = req.file ? await saveImage('tickets', req.file) : null;
  try {
    return await fn(image);
  } catch (e) {
    if (image) await storage.remove('tickets', image);
    throw e;
  }
}

router.get('/support', requireUser, async (req, res) => {
  const rows = await q.all(`SELECT t.*, (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS n
    FROM tickets t WHERE t.user_id = ? ORDER BY (t.status = 'closed'), t.updated_at DESC LIMIT 100`, req.user.id);
  res.render('support', { nav: 'support', rows, TOPICS: tickets.TOPICS, TSTATUS: tickets.STATUS });
});

router.get('/support/new', requireUser, async (req, res) => {
  const orderId = Number(req.query.order) || null;
  if (orderId) {
    const existing = await tickets.openForOrder(req.user.id, orderId);
    if (existing) {
      req.flash('info', 'คำสั่งซื้อนี้มีเรื่องที่แจ้งไว้แล้ว พิมพ์เพิ่มในเรื่องเดิมได้เลย');
      return res.redirect(`/support/${existing.id}`);
    }
  }
  const orders = await shop.orderViews(await q.all("SELECT * FROM orders WHERE user_id = ? AND status <> 'cancelled' ORDER BY id DESC LIMIT 30", req.user.id));
  res.render('support-new', { nav: 'support', orders, orderId, itemId: Number(req.query.item) || null, TOPICS: tickets.TOPICS, topic: String(req.query.topic || '') });
});

router.post('/support/new', requireUser, upload.single('image'), csrfAfterUpload, async (req, res) => {
  const id = await withImage(req, (image) => tickets.create(req.user.id, {
    orderId: Number(req.body.order_id) || null,
    itemId: Number(req.body.item_id) || null,
    topic: String(req.body.topic || ''),
    body: req.body.body,
    image,
  }));
  req.flash('ok', 'ส่งเรื่องให้ร้านแล้ว ร้านจะตอบกลับในหน้านี้ เราจะขึ้นตัวเลขเตือนที่เมนูบัญชีเมื่อร้านตอบ');
  res.redirect(`/support/${id}`);
});

async function ownTicket(req) {
  const t = await q.get('SELECT * FROM tickets WHERE id = ? AND user_id = ?', Number(req.params.id), req.user.id);
  if (!t) throw new shop.ShopError('ไม่พบเรื่องที่แจ้ง');
  return t;
}

router.get('/support/:id(\\d+)', requireUser, async (req, res) => {
  const t = await ownTicket(req);
  if (t.user_unread) await q.run('UPDATE tickets SET user_unread = 0 WHERE id = ?', t.id);
  const order = t.order_id ? await shop.orderView(await q.get('SELECT * FROM orders WHERE id = ?', t.order_id)) : null;
  res.render('support-thread', { nav: 'support', t, order, msgs: await tickets.messages(t.id), TOPICS: tickets.TOPICS, TSTATUS: tickets.STATUS, admin: false });
});

router.post('/support/:id(\\d+)/reply', requireUser, upload.single('image'), csrfAfterUpload, async (req, res) => {
  const t = await ownTicket(req);
  await withImage(req, (image) => tickets.reply(t.id, 'user', req.user.id, req.body.body, { image }));
  req.flash('ok', t.status === 'closed' ? 'เปิดเรื่องนี้ใหม่และส่งข้อความแล้ว' : 'ส่งข้อความแล้ว');
  res.redirect(`/support/${t.id}#end`);
});

router.post('/support/:id(\\d+)/close', requireUser, async (req, res) => {
  const t = await ownTicket(req);
  await tickets.setStatus(t.id, 'closed');
  req.flash('ok', 'ปิดเรื่องแล้ว ขอบคุณที่แจ้งให้ทราบ');
  res.redirect(`/support/${t.id}`);
});

// Pictures in a report: only its owner and admins can open them.
router.get('/support/files/:file', requireUser, async (req, res) => {
  const file = String(req.params.file);
  if (!storage.FILE_RE.test(file)) return res.sendStatus(404);
  const t = await tickets.ticketOfImage(file);
  if (!t || (t.user_id !== req.user.id && !isStaff(req.user))) return res.sendStatus(404);
  await storage.send('tickets', file, res);
});

module.exports = router;
