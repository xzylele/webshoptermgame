'use strict';
// Lucky wheel: customers spin with reward points (plus a free spin a day for customers who have bought
// something) and win points, wallet credit, a personal coupon or nothing. Never paid with money.
// Prizes and their chances are set by the admin at /admin/wheel; settings live in the settings table.
const crypto = require('node:crypto');
const { q, tx, getSetting } = require('../db');
const { ShopError, baht } = require('./shop');
const members = require('./members');

const KINDS = {
  points: 'แต้ม',
  wallet: 'เงินเข้ากระเป๋า',
  coupon: 'คูปองส่วนลด %',
  none: 'ไม่ได้รางวัล',
};
const COUPON_DAYS = 7;
const MAX_PRIZES = 12;

function config() {
  const num = (k, d, min, max) => {
    const v = getSetting(k, '');
    const n = Math.trunc(Number(v));
    return v !== '' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
  };
  return {
    enabled: getSetting('wheel_enabled', '0') === '1',
    cost: num('wheel_cost', 20, 1, 100000),             // points per spin
    freePerDay: num('wheel_free_per_day', 1, 0, 10),     // free spins a day
    freeNeedsOrder: getSetting('wheel_free_needs_order', '1') === '1', // free spins only after a first purchase
    maxPerDay: num('wheel_max_per_day', 10, 1, 1000),   // all spins a day (free + points)
  };
}

// What the wheel shows: active prizes in order. Prizes whose stock ran out stay on the wheel but can't be won.
async function prizes() {
  return (await q.all('SELECT * FROM wheel_prizes WHERE active = 1 ORDER BY sort, id')).map((p) => ({
    ...p, soldOut: p.stock != null && p.won >= p.stock,
  }));
}

function describe(p) {
  if (p.kind === 'points') return `${Number(p.value).toLocaleString()} แต้ม`;
  if (p.kind === 'wallet') return `เงิน ${baht(p.value)} เข้ากระเป๋า`;
  if (p.kind === 'coupon') return `คูปองลด ${p.value}%` + (p.cap ? ` (สูงสุด ${baht(p.cap)})` : '');
  return 'ไม่ได้รางวัล';
}

const TODAY = "(created_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date";

// The customer's spins left today.
async function status(userId) {
  const c = config();
  const u = await q.get('SELECT points, spent FROM users WHERE id = ?', userId);
  const t = await q.get(`SELECT COUNT(*) AS n, COALESCE(SUM(free), 0) AS f FROM wheel_spins WHERE user_id = ? AND ${TODAY}`, userId);
  const left = Math.max(0, c.maxPerDay - t.n);
  const freeAllowed = !c.freeNeedsOrder || u.spent > 0;
  const freeLeft = freeAllowed ? Math.min(left, Math.max(0, c.freePerDay - t.f)) : 0;
  return { ...c, points: u.points, spinsToday: t.n, left, freeLeft, freeLocked: c.freePerDay > 0 && !freeAllowed, canSpin: c.enabled && left > 0 && (freeLeft > 0 || u.points >= c.cost) };
}

function couponCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return 'SPIN-' + [...crypto.randomBytes(6)].map((b) => A[b % A.length]).join('');
}

// One spin. Returns { prize, index (position on the wheel), free, message, coupon }.
function spin(userId) {
  return tx(async () => {
    const st = await status(userId);
    if (!st.enabled) throw new ShopError('กงล้อนำโชคปิดอยู่ตอนนี้');
    if (st.left <= 0) throw new ShopError(`วันนี้หมุนครบ ${st.maxPerDay} ครั้งแล้ว พรุ่งนี้มาหมุนใหม่นะ`);
    const free = st.freeLeft > 0;
    if (!free && st.points < st.cost) throw new ShopError(`แต้มไม่พอ ต้องใช้ ${st.cost} แต้มต่อครั้ง (มี ${st.points} แต้ม)`);

    const list = await prizes();
    const pool = list.filter((p) => !p.soldOut && p.weight > 0);
    if (!pool.length) throw new ShopError('กงล้อยังไม่มีรางวัล');
    let r = crypto.randomInt(pool.reduce((s, p) => s + p.weight, 0));
    const prize = pool.find((p) => (r -= p.weight) < 0);
    // stock guard: another spin may have taken the last one a moment ago
    const g = await q.run('UPDATE wheel_prizes SET won = won + 1 WHERE id = ? AND (stock IS NULL OR won < stock)', prize.id);
    if (!g.changes) throw new ShopError('รางวัลเพิ่งหมด ลองหมุนใหม่อีกครั้ง');

    if (!free) await members.addPoints(userId, -st.cost, 'wheel', 'wheel', 'หมุนกงล้อนำโชค');
    let coupon = null;
    const spinId = await q.insert('INSERT INTO wheel_spins(user_id, prize_id, label, kind, value, cost_points, free) VALUES (?,?,?,?,?,?,?)',
      userId, prize.id, prize.label, prize.kind, prize.value, free ? 0 : st.cost, free ? 1 : 0);
    if (prize.kind === 'points') {
      await members.addPoints(userId, prize.value, 'wheel', 'wheel:' + spinId, 'รางวัลกงล้อนำโชค');
    } else if (prize.kind === 'wallet') {
      await q.run('UPDATE users SET balance = balance + ? WHERE id = ?', prize.value, userId);
      await q.run('INSERT INTO wallet_tx(user_id, amount, kind, ref, note) VALUES (?,?,?,?,?)', userId, prize.value, 'wheel', 'wheel:' + spinId, 'รางวัลกงล้อนำโชค');
    } else if (prize.kind === 'coupon') {
      for (;;) {
        coupon = couponCode();
        const ok = await q.run(`INSERT INTO coupons(code, percent, max_discount, min_total, max_uses, expires_at, user_id)
          VALUES (?,?,?,0,1, to_char((now() AT TIME ZONE 'Asia/Bangkok')::date + ?::int, 'YYYY-MM-DD'), ?) ON CONFLICT (code) DO NOTHING`,
          coupon, prize.value, prize.cap, COUPON_DAYS, userId);
        if (ok.changes) break;
      }
      await q.run('UPDATE wheel_spins SET coupon_code = ? WHERE id = ?', coupon, spinId);
    }
    const index = list.findIndex((p) => p.id === prize.id);
    const message = prize.kind === 'none' ? 'เสียดายจัง ไม่ได้รางวัล ลองใหม่นะ'
      : prize.kind === 'coupon' ? `ได้ ${describe(prize)} โค้ด ${coupon} ใช้ได้ ${COUPON_DAYS} วัน (ใส่ที่หน้าตะกร้า)`
        : `ยินดีด้วย! ได้ ${describe(prize)}`;
    return { prize, index, free, message, coupon };
  });
}

// Customer's own recent spins, and the shop-wide recent winners (names masked).
function history(userId, limit = 20) {
  return q.all(`SELECT s.*, c.uses AS coupon_used, c.expires_at AS coupon_expires FROM wheel_spins s
    LEFT JOIN coupons c ON c.code = s.coupon_code WHERE s.user_id = ? ORDER BY s.id DESC LIMIT ?`, userId, limit);
}
async function recentWinners(limit = 10) {
  const { maskName } = require('./reviews');
  return (await q.all(`SELECT s.label, s.kind, s.created_at, u.name FROM wheel_spins s JOIN users u ON u.id = s.user_id
    WHERE s.kind <> 'none' ORDER BY s.id DESC LIMIT ?`, limit)).map((r) => ({ ...r, who: maskName(r.name) }));
}

module.exports = { KINDS, COUPON_DAYS, MAX_PRIZES, config, prizes, describe, status, spin, history, recentWinners };
