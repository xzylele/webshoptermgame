'use strict';
// Member tiers (by lifetime spend) and reward points.
//   tier:   users.spent (satang paid, minus refunds) picks the tier; the tier gives a % off normal-priced items.
//   points: earned when an order is paid (1 point per `points_earn_baht` baht), spent at checkout
//           (1 point = `points_value` satang, at most `points_max_percent`% of the order).
// All settings live in the settings table and are edited at /admin/members.
const { q, getSetting } = require('../db');

const DEFAULT_TIERS = [
  { name: 'Member', min: 0, percent: 0 },
  { name: 'Silver', min: 200000, percent: 2 },
  { name: 'Gold', min: 1000000, percent: 3 },
  { name: 'Diamond', min: 3000000, percent: 5 },
];

function tiers() {
  let list;
  try { list = JSON.parse(getSetting('member_tiers', '')); } catch { list = null; }
  if (!Array.isArray(list) || !list.length) list = DEFAULT_TIERS;
  list = list.map((t) => ({ name: String(t.name), min: Math.max(0, Number(t.min) || 0), percent: Math.min(50, Math.max(0, Number(t.percent) || 0)) }))
    .sort((a, b) => a.min - b.min);
  list[0].min = 0; // everyone has a tier
  return list;
}

// The tier for a lifetime spend, plus how far the next one is.
function tierOf(spent) {
  const list = tiers();
  let i = 0;
  while (i + 1 < list.length && spent >= list[i + 1].min) i++;
  const next = list[i + 1] || null;
  return { ...list[i], index: i, next, toNext: next ? next.min - spent : 0, progress: next ? Math.min(100, Math.round(((spent - list[i].min) / (next.min - list[i].min)) * 100)) : 100 };
}

function pointsConfig() {
  const num = (k, d) => { const n = Number(getSetting(k, '')); return Number.isFinite(n) && getSetting(k, '') !== '' ? n : d; };
  return {
    enabled: getSetting('points_enabled', '1') === '1',
    earnBaht: Math.max(1, num('points_earn_baht', 10)),     // pay this many baht → 1 point
    value: Math.max(1, num('points_value', 10)),            // 1 point is worth this many satang
    minRedeem: Math.max(0, num('points_min_redeem', 100)),  // need at least this many points to use them
    maxPercent: Math.min(100, Math.max(1, num('points_max_percent', 50))),
  };
}

const earnFor = (total) => {
  const c = pointsConfig();
  return c.enabled ? Math.floor(total / (c.earnBaht * 100)) : 0;
};

// Must run inside tx(). Points never go below zero.
async function addPoints(userId, points, kind, ref, note) {
  points = Math.trunc(points);
  if (!points) return;
  await q.run('UPDATE users SET points = GREATEST(points + ?, 0) WHERE id = ?', points, userId);
  await q.run('INSERT INTO points_tx(user_id, points, kind, ref, note) VALUES (?,?,?,?,?)', userId, points, kind, ref || null, note || null);
}

module.exports = { DEFAULT_TIERS, tiers, tierOf, pointsConfig, earnFor, addPoints };
