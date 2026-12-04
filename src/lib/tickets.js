'use strict';
// Problem reports: a conversation between a customer and the shop about one order (or in general).
// status: open (waiting for the shop) → answered (shop replied) → closed. A new message from the
// customer re-opens it. Message text is encrypted because customers may paste account details.
const { q, tx } = require('../db');
const { encrypt, decrypt } = require('./crypto');
const { ShopError } = require('./shop');
const notify = require('./notify');

const TOPICS = {
  code: 'โค้ด / บัตรใช้ไม่ได้',
  account: 'ไอดีมีปัญหา / ถูกดึงคืน',
  missing: 'ยังไม่ได้รับของ',
  payment: 'การชำระเงิน / สลิป',
  other: 'อื่น ๆ',
};
const STATUS = {
  open: { label: 'รอร้านตอบ', cls: 'wait' },
  answered: { label: 'ร้านตอบแล้ว', cls: 'run' },
  closed: { label: 'ปิดแล้ว', cls: 'muted' },
};
const MAX_OPEN = 5;

function cleanBody(body) {
  body = String(body || '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  if (!body) throw new ShopError('พิมพ์รายละเอียดปัญหาก่อนส่ง');
  return body;
}

// The open (not closed) report a customer already has for an order, if any.
function openForOrder(userId, orderId) {
  return q.get("SELECT id FROM tickets WHERE user_id = ? AND order_id = ? AND status <> 'closed' ORDER BY id DESC LIMIT 1", userId, orderId);
}

// Creates a report. image = stored file name or null. Returns the ticket id.
async function create(userId, { orderId = null, itemId = null, topic, body, image = null }) {
  if (!TOPICS[topic]) throw new ShopError('เลือกหัวข้อปัญหา');
  body = cleanBody(body);
  return tx(async () => {
    if (orderId) {
      const o = await q.get('SELECT id FROM orders WHERE id = ? AND user_id = ?', orderId, userId);
      if (!o) throw new ShopError('ไม่พบคำสั่งซื้อนี้');
      if (itemId && !(await q.get('SELECT id FROM order_items WHERE id = ? AND order_id = ?', itemId, orderId))) itemId = null;
      const existing = await openForOrder(userId, orderId);
      if (existing) throw new ShopError('คำสั่งซื้อนี้มีเรื่องที่แจ้งไว้แล้ว พิมพ์เพิ่มในเรื่องเดิมได้เลย');
    } else {
      itemId = null;
    }
    const open = (await q.get("SELECT COUNT(*) AS n FROM tickets WHERE user_id = ? AND status <> 'closed'", userId)).n;
    if (open >= MAX_OPEN) throw new ShopError(`มีเรื่องที่ยังไม่ปิด ${open} เรื่อง รอร้านตอบก่อนแจ้งเรื่องใหม่นะ`);
    const id = await q.insert('INSERT INTO tickets(user_id, order_id, order_item_id, topic) VALUES (?,?,?,?)', userId, orderId, itemId, topic);
    await q.run("INSERT INTO ticket_messages(ticket_id, author, author_id, body_enc, image) VALUES (?, 'user', ?, ?, ?)", id, userId, encrypt(body), image);
    return id;
  });
}

// Adds a message. by = 'user' | 'admin'. Admins may close the report in the same step.
async function reply(ticketId, by, authorId, body, { image = null, close = false } = {}) {
  body = cleanBody(body);
  return tx(async () => {
    const t = await q.get('SELECT * FROM tickets WHERE id = ?', ticketId);
    if (!t) throw new ShopError('ไม่พบเรื่องที่แจ้ง');
    if (by === 'user' && t.user_id !== authorId) throw new ShopError('ไม่พบเรื่องที่แจ้ง');
    await q.run('INSERT INTO ticket_messages(ticket_id, author, author_id, body_enc, image) VALUES (?,?,?,?,?)', ticketId, by, authorId, encrypt(body), image);
    if (by === 'user') {
      await q.run("UPDATE tickets SET status = 'open', closed_at = NULL, updated_at = now() WHERE id = ?", ticketId);
    } else {
      await q.run(`UPDATE tickets SET status = ?, user_unread = 1, updated_at = now(), closed_at = CASE WHEN ? THEN now() END WHERE id = ?`,
        close ? 'closed' : 'answered', close, ticketId);
      await notify.add(t.user_id, 'reply', `ร้านตอบเรื่องที่คุณแจ้ง (${TOPICS[t.topic] || 'แจ้งปัญหา'})${close ? ' และปิดเรื่องแล้ว' : ''}`, `/support/${ticketId}`);
    }
  });
}

async function setStatus(ticketId, status) {
  if (!['open', 'closed'].includes(status)) throw new ShopError('สถานะไม่ถูกต้อง');
  await q.run('UPDATE tickets SET status = ?, updated_at = now(), closed_at = CASE WHEN ? THEN now() END WHERE id = ?', status, status === 'closed', ticketId);
}

async function messages(ticketId) {
  return (await q.all('SELECT * FROM ticket_messages WHERE ticket_id = ? ORDER BY id', ticketId))
    .map((m) => ({ ...m, body: decrypt(m.body_enc) }));
}

// The ticket a stored picture belongs to (for the access check when serving it).
function ticketOfImage(file) {
  return q.get('SELECT t.* FROM ticket_messages m JOIN tickets t ON t.id = m.ticket_id WHERE m.image = ?', file);
}

module.exports = { TOPICS, STATUS, MAX_OPEN, create, reply, setStatus, messages, openForOrder, ticketOfImage };
