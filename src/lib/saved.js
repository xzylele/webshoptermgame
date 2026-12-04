'use strict';
// Game UIDs / in-game names a customer used before, so they can pick them instead of typing again.
// Saved automatically when an order is created; customers can rename or delete them on the account page.
const { q } = require('../db');

const KEEP = 8; // per game / product

// 'game:3' for top-up packages (all packages of a game share UIDs), 'product:7' for items that need a name.
function scopeOf(info) {
  if (info.refType === 'package' && info.gameId) return `game:${info.gameId}`;
  if (info.refType === 'product') return `product:${info.refId}`;
  return null;
}

// Inside tx(): remember the targets of an order's items.
async function remember(userId, items) {
  const seen = new Set();
  for (const i of items) {
    const scope = scopeOf(i);
    const target = String(i.target || '').trim();
    if (!scope || !i.needsTarget || !target) continue;
    const server = String(i.server || '').trim();
    await q.run(`INSERT INTO saved_targets(user_id, scope, target, server) VALUES (?,?,?,?)
      ON CONFLICT (user_id, scope, target, server) DO UPDATE SET last_used_at = now()`, userId, scope, target.slice(0, 100), server.slice(0, 50));
    seen.add(scope);
  }
  for (const scope of seen) {
    await q.run(`DELETE FROM saved_targets WHERE user_id = ? AND scope = ? AND id NOT IN
      (SELECT id FROM saved_targets WHERE user_id = ? AND scope = ? ORDER BY last_used_at DESC LIMIT ?)`, userId, scope, userId, scope, KEEP);
  }
}

// scope -> [{id, target, server, nickname}] most recent first.
async function forUser(userId) {
  const m = new Map();
  if (!userId) return m;
  for (const r of await q.all('SELECT * FROM saved_targets WHERE user_id = ? ORDER BY last_used_at DESC, id DESC', userId)) {
    if (!m.has(r.scope)) m.set(r.scope, []);
    m.get(r.scope).push(r);
  }
  return m;
}

// For the account page: every saved UID with the game / product name.
function listWithNames(userId) {
  return q.all(`SELECT s.*, COALESCE(g.name, p.title, '(ลบแล้ว)') AS name FROM saved_targets s
    LEFT JOIN games g ON s.scope = 'game:' || g.id
    LEFT JOIN products p ON s.scope = 'product:' || p.id
    WHERE s.user_id = ? ORDER BY COALESCE(g.sort, 1000), name, s.last_used_at DESC`, userId);
}

module.exports = { scopeOf, remember, forUser, listWithNames };
