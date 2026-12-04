'use strict';
// Back-office activity log: which owner/staff account approved, refunded or changed what.
const { q } = require('../db');

const ACTIONS = {
  order_approve: 'ยืนยันชำระเงิน',
  order_reject: 'ยกเลิกคำสั่งซื้อ',
  order_fulfill: 'ลองส่งโค้ดอีกครั้ง',
  item_status: 'เปลี่ยนสถานะรายการ',
  item_refund: 'คืนเงินรายการ',
  topup_approve: 'อนุมัติเติมเงิน',
  topup_reject: 'ปฏิเสธเติมเงิน',
  balance: 'ปรับยอดเงินลูกค้า',
  points: 'ปรับแต้มลูกค้า',
  team: 'เปลี่ยนสิทธิ์ทีมงาน',
};

// ref: 'order:12', 'item:5', 'topup:3', 'user:7'
async function log(req, action, ref, detail = null) {
  await q.run('INSERT INTO admin_log(admin_id, action, ref, detail) VALUES (?,?,?,?)',
    req.user.id, action, ref || null, detail ? String(detail).slice(0, 300) : null);
}

async function recent({ ref = null, refs = null, limit = 100 } = {}) {
  const where = refs ? `WHERE l.ref = ANY(?)` : ref ? 'WHERE l.ref = ?' : '';
  const args = refs ? [refs] : ref ? [ref] : [];
  return q.all(`SELECT l.*, u.name AS admin_name, u.role AS admin_role FROM admin_log l JOIN users u ON u.id = l.admin_id
    ${where} ORDER BY l.id DESC LIMIT ${Number(limit) || 100}`, ...args);
}

// Link in the back office for a log reference.
function refLink(ref) {
  const [kind, id] = String(ref || '').split(':');
  if (kind === 'order') return { href: `/admin/orders/${id}`, text: `#${id}` };
  if (kind === 'user') return { href: `/admin/users/${id}`, text: `ลูกค้า #${id}` };
  if (kind === 'topup') return { href: '/admin/topups?f=all', text: `เติมเงิน #${id}` };
  return null;
}

module.exports = { ACTIONS, log, recent, refLink };
