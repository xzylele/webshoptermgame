'use strict';
// Back office: problem reports from customers. Mounted on the admin router (already admin-only).
const { q } = require('../db');
const shop = require('../lib/shop');
const tickets = require('../lib/tickets');
const storage = require('../lib/storage');
const { imageUpload, saveImage } = require('../lib/web');

const FILTERS = [
  { id: 'open', label: 'รอร้านตอบ', where: "t.status = 'open'" },
  { id: 'answered', label: 'ตอบแล้ว รอลูกค้า', where: "t.status = 'answered'" },
  { id: 'closed', label: 'ปิดแล้ว', where: "t.status = 'closed'" },
  { id: 'all', label: 'ทั้งหมด', where: '1=1' },
];

module.exports = function mount(router) {
  const upload = imageUpload();
  const csrfAfterUpload = (req, res, next) => req.app.locals.csrfCheck(req, res, next);

  router.get('/tickets', async (req, res) => {
    const f = FILTERS.find((x) => x.id === req.query.f) || FILTERS[0];
    const rows = await q.all(`SELECT t.*, u.name, u.email, (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id) AS n
      FROM tickets t JOIN users u ON u.id = t.user_id WHERE ${f.where} ORDER BY t.updated_at ${f.id === 'open' ? 'ASC' : 'DESC'} LIMIT 200`);
    res.render('admin/tickets', { section: 'tickets', rows, filters: FILTERS, f: f.id, TOPICS: tickets.TOPICS, TSTATUS: tickets.STATUS });
  });

  router.get('/tickets/:id(\\d+)', async (req, res) => {
    const t = await q.get('SELECT t.*, u.name, u.email, u.phone FROM tickets t JOIN users u ON u.id = t.user_id WHERE t.id = ?', Number(req.params.id));
    if (!t) return res.redirect('/admin/tickets');
    const [order, msgs, others] = await Promise.all([
      t.order_id ? q.get('SELECT * FROM orders WHERE id = ?', t.order_id).then((o) => shop.orderView(o)) : null,
      tickets.messages(t.id),
      q.all('SELECT id, topic, status, created_at FROM tickets WHERE user_id = ? AND id <> ? ORDER BY id DESC LIMIT 5', t.user_id, t.id),
    ]);
    res.render('admin/ticket', { section: 'tickets', t, order, msgs, others, TOPICS: tickets.TOPICS, TSTATUS: tickets.STATUS });
  });

  router.post('/tickets/:id(\\d+)/reply', upload.single('image'), csrfAfterUpload, async (req, res) => {
    const id = Number(req.params.id);
    const image = req.file ? await saveImage('tickets', req.file) : null;
    try {
      await tickets.reply(id, 'admin', req.user.id, req.body.body, { image, close: req.body.close === '1' });
    } catch (e) {
      if (image) await storage.remove('tickets', image);
      throw e;
    }
    req.flash('ok', req.body.close === '1' ? 'ตอบและปิดเรื่องแล้ว' : 'ตอบลูกค้าแล้ว ลูกค้าจะเห็นตัวเลขเตือนที่เมนูบัญชี');
    res.redirect(`/admin/tickets/${id}#end`);
  });

  router.post('/tickets/:id(\\d+)/status', async (req, res) => {
    await tickets.setStatus(Number(req.params.id), req.body.status === 'open' ? 'open' : 'closed');
    req.flash('ok', req.body.status === 'open' ? 'เปิดเรื่องอีกครั้งแล้ว' : 'ปิดเรื่องแล้ว');
    res.redirect(`/admin/tickets/${Number(req.params.id)}`);
  });
};
