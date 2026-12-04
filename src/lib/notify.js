'use strict';
// The bell on the shop: short messages to a customer when something happens to their order, wallet or report.
// Never put codes, passwords or other secrets in the text (it is stored as plain text).
const { q } = require('../db');

// kind → icon on the notifications page
const KINDS = {
  delivered: 'check', paid: 'check', problem: 'clock', refund: 'wallet', cancelled: 'clock',
  topup: 'wallet', topup_rejected: 'wallet', reply: 'chat', balance: 'wallet', points: 'crown',
};
const KEEP_DAYS = 90;
const MAX_PER_USER = 200;

// Works inside or outside tx().
async function add(userId, kind, text, link = null) {
  if (!userId) return;
  await q.run('INSERT INTO notifications(user_id, kind, text, link) VALUES (?,?,?,?)', userId, kind, String(text).slice(0, 300), link);
}

function list(userId, limit = 50) {
  return q.all('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?', userId, limit);
}

async function markAllRead(userId) {
  return (await q.run('UPDATE notifications SET read_at = now() WHERE user_id = ? AND read_at IS NULL', userId)).changes;
}

// Old ones go away. Called by the minute job, does the work at most once an hour.
let lastCleanup = 0;
async function cleanup() {
  if (Date.now() - lastCleanup < 3600 * 1000) return;
  lastCleanup = Date.now();
  await q.run(`DELETE FROM notifications WHERE created_at < now() - make_interval(days => ${KEEP_DAYS})`);
  await q.run(`DELETE FROM notifications n WHERE n.id < (SELECT id FROM notifications m WHERE m.user_id = n.user_id ORDER BY id DESC OFFSET ${MAX_PER_USER - 1} LIMIT 1)`);
}

module.exports = { KINDS, add, list, markAllRead, cleanup };
