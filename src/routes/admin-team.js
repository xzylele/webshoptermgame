'use strict';
// Back office: one customer's full page (/admin/users/:id) and the team page (/admin/staff, owner only).
// Mounted on the admin router (already staff-or-owner; /staff is owner-only there).
const { q, tx } = require('../db');
const shop = require('../lib/shop');
const members = require('../lib/members');
const saved = require('../lib/saved');
const tickets = require('../lib/tickets');
const audit = require('../lib/audit');
const { ROLES } = require('../lib/web');

const WALLET_KINDS = { topup: 'เติมเงิน', purchase: 'ซื้อของ', refund: 'คืนเงิน', adjust: 'แอดมินปรับยอด', gift: 'โค้ดเงินสด', wheel: 'กงล้อนำโชค' };
const POINT_KINDS = { earn: 'ได้จากการซื้อ', use: 'ใช้ลดราคา', return: 'คืนแต้ม', revoke: 'ดึงแต้มคืน', adjust: 'แอดมินปรับแต้ม', wheel: 'กงล้อนำโชค' };

module.exports = function mount(router) {
  // ---------- one customer ----------
  router.get('/users/:id(\\d+)', async (req, res) => {
    const id = Number(req.params.id);
    const u = await q.get('SELECT id, email, name, phone, role, balance, points, spent, created_at FROM users WHERE id = ?', id);
    if (!u) return res.status(404).render('error', { title: 'ไม่พบลูกค้า', message: '' });
    const [stats, orders, walletTx, pointsTx, tks, spins, topups, log] = await Promise.all([
      q.get(`SELECT COUNT(*) FILTER (WHERE status IN ('paid','completed')) AS paid,
          COALESCE(SUM(total) FILTER (WHERE status IN ('paid','completed')), 0) AS paid_sum,
          COUNT(*) FILTER (WHERE status = 'refunded') AS refunded,
          COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled,
          COUNT(*) FILTER (WHERE status IN ('pending_payment','verifying')) AS waiting,
          MAX(paid_at) AS last_paid
        FROM orders WHERE user_id = ?`, id),
      q.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 30', id).then(shop.orderViews),
      q.all('SELECT * FROM wallet_tx WHERE user_id = ? ORDER BY id DESC LIMIT 30', id),
      q.all('SELECT * FROM points_tx WHERE user_id = ? ORDER BY id DESC LIMIT 30', id),
      q.all('SELECT id, topic, status, order_id, updated_at FROM tickets WHERE user_id = ? ORDER BY id DESC LIMIT 20', id),
      q.all('SELECT * FROM wheel_spins WHERE user_id = ? ORDER BY id DESC LIMIT 20', id),
      q.all('SELECT * FROM topups WHERE user_id = ? ORDER BY id DESC LIMIT 20', id),
      audit.recent({ ref: `user:${id}`, limit: 30 }),
    ]);
    res.render('admin/user', {
      section: 'users', u, stats, orders, walletTx, pointsTx, tks, spins, topups, log,
      tier: members.tierOf(u.spent), savedList: await saved.listWithNames(id),
      TOPICS: tickets.TOPICS, TSTATUS: tickets.STATUS, WALLET_KINDS, POINT_KINDS, ROLES, ACTIONS: audit.ACTIONS,
    });
  });

  // ---------- team (owner only) ----------
  router.get('/staff', async (req, res) => {
    const team = await q.all(`SELECT u.id, u.email, u.name, u.role, u.created_at,
        (SELECT MAX(created_at) FROM admin_log l WHERE l.admin_id = u.id) AS last_action
      FROM users u WHERE u.role IN ('admin','staff') ORDER BY (u.role = 'admin') DESC, u.id`);
    res.render('admin/staff', { section: 'staff', team, ROLES, log: await audit.recent({ limit: 100 }), ACTIONS: audit.ACTIONS, refLink: audit.refLink });
  });

  // Give an existing customer account back-office access (they sign up on the shop first).
  router.post('/staff', async (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const role = req.body.role === 'admin' ? 'admin' : 'staff';
    if (!email) throw new shop.ShopError('กรอกอีเมลของบัญชีที่จะเพิ่ม');
    const u = await q.get('SELECT id, name, role FROM users WHERE lower(email) = ?', email);
    if (!u) throw new shop.ShopError('ไม่พบบัญชีอีเมลนี้ ให้คนนั้นสมัครสมาชิกที่หน้าร้านก่อน แล้วค่อยเพิ่มที่นี่');
    if (u.role !== 'user') throw new shop.ShopError(`${u.name} เป็น${ROLES[u.role] || 'ทีมงาน'}อยู่แล้ว`);
    await setRole(req, u, role);
    req.flash('ok', `เพิ่ม ${u.name} เป็น${ROLES[role]}แล้ว ให้เขาออกจากระบบแล้วเข้าใหม่ จะเห็นเมนูหลังบ้าน`);
    res.redirect('/admin/staff');
  });

  router.post('/staff/:id(\\d+)/role', async (req, res) => {
    const role = ['admin', 'staff', 'user'].includes(req.body.role) ? req.body.role : null;
    if (!role) throw new shop.ShopError('สิทธิ์ไม่ถูกต้อง');
    const u = await q.get('SELECT id, name, role FROM users WHERE id = ?', Number(req.params.id));
    if (!u || u.role === 'user') throw new shop.ShopError('ไม่พบทีมงานคนนี้');
    if (u.id === req.user.id) throw new shop.ShopError('เปลี่ยนสิทธิ์ของตัวเองไม่ได้ ให้เจ้าของร้านอีกคนเปลี่ยนให้');
    if (u.role === role) return res.redirect('/admin/staff');
    await setRole(req, u, role);
    req.flash('ok', role === 'user' ? `เอา ${u.name} ออกจากทีมแล้ว (บัญชียังใช้ซื้อของได้ตามปกติ)` : `เปลี่ยน ${u.name} เป็น${ROLES[role]}แล้ว`);
    res.redirect('/admin/staff');
  });

  async function setRole(req, u, role) {
    await tx(async () => {
      await q.run('UPDATE users SET role = ? WHERE id = ?', role, u.id);
      // Never leave the shop without an owner.
      if (!(await q.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")).n) throw new shop.ShopError('ต้องมีเจ้าของร้านอย่างน้อย 1 คน');
    });
    await audit.log(req, 'team', `user:${u.id}`, `${u.name}: ${ROLES[u.role] || 'ลูกค้า'} → ${ROLES[role] || 'ลูกค้า'}`);
  }
};
