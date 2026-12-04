'use strict';
// Gift codes: cash vouchers the shop sells or gives away. A customer types one on the wallet page
// and its value goes into their wallet balance.
// Codes are looked up by an HMAC of the normalised code and stored encrypted (shown only to admins).
// Each customer can use a given code once; max_uses limits how many customers can use it.
const crypto = require('node:crypto');
const { q, tx } = require('../db');
const { encrypt, decrypt, hmac } = require('./crypto');

const { ShopError } = require('./shop');
class GiftError extends ShopError {}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I
const normalize = (code) => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashOf = (code) => hmac('gift:' + normalize(code));

function generate() {
  const bytes = crypto.randomBytes(12);
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
  return `GT-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function expired(c) {
  return c.expires_at && new Date(c.expires_at + 'T23:59:59+07:00') < new Date();
}

// Creates `count` random codes, or one code with the text `custom`. Returns the codes.
async function create({ amount, count = 1, maxUses = 1, expiresAt = null, batch = '', custom = '' }) {
  if (!Number.isInteger(amount) || amount < 100 || amount > 10000000) throw new GiftError('มูลค่าโค้ดต้องอยู่ระหว่าง ฿1 ถึง ฿100,000');
  count = custom ? 1 : Math.trunc(Number(count));
  if (!(count >= 1 && count <= 500)) throw new GiftError('สร้างได้ครั้งละ 1–500 โค้ด');
  maxUses = Math.trunc(Number(maxUses) || 1);
  if (!(maxUses >= 1 && maxUses <= 100000)) throw new GiftError('จำนวนคนที่ใช้ได้ต้องอยู่ระหว่าง 1–100,000');
  if (custom) {
    custom = String(custom).trim().toUpperCase();
    if (!/^[A-Z0-9-]{6,30}$/.test(custom) || normalize(custom).length < 6) throw new GiftError('โค้ดที่ตั้งเองใช้ A-Z, 0-9 และ - ยาว 6–30 ตัว');
  }
  if (expiresAt && !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)) expiresAt = null;
  batch = String(batch || '').trim().slice(0, 60);
  return tx(async () => {
    const out = [];
    while (out.length < count) {
      const code = custom || generate();
      const r = await q.run(`INSERT INTO gift_codes(code_hash, code_enc, amount, max_uses, batch, expires_at) VALUES (?,?,?,?,?,?)
        ON CONFLICT (code_hash) DO NOTHING`, hashOf(code), encrypt(code), amount, maxUses, batch, expiresAt);
      if (r.changes) out.push(code);
      else if (custom) throw new GiftError('มีโค้ดนี้อยู่แล้ว ตั้งชื่ออื่น');
    }
    return out;
  });
}

// Adds the code's value to the customer's wallet. Returns the amount.
function redeem(userId, code) {
  if (normalize(code).length < 6) return Promise.reject(new GiftError('กรอกโค้ดให้ครบ'));
  return tx(async () => {
    const c = await q.get('SELECT * FROM gift_codes WHERE code_hash = ?', hashOf(code));
    if (!c || !c.active) throw new GiftError('ไม่พบโค้ดนี้ หรือโค้ดถูกปิดใช้งาน');
    if (expired(c)) throw new GiftError('โค้ดนี้หมดอายุแล้ว');
    if (await q.get('SELECT id FROM gift_redemptions WHERE code_id = ? AND user_id = ?', c.id, userId)) throw new GiftError('คุณใช้โค้ดนี้ไปแล้ว');
    const r = await q.run('UPDATE gift_codes SET uses = uses + 1 WHERE id = ? AND uses < max_uses', c.id);
    if (!r.changes) throw new GiftError('โค้ดนี้ถูกใช้ครบแล้ว');
    await q.run('INSERT INTO gift_redemptions(code_id, user_id, amount) VALUES (?,?,?)', c.id, userId, c.amount);
    await q.run('UPDATE users SET balance = balance + ? WHERE id = ?', c.amount, userId);
    await q.run('INSERT INTO wallet_tx(user_id, amount, kind, ref, note) VALUES (?,?,?,?,?)', userId, c.amount, 'gift', 'gift:' + c.id, 'เติมเงินด้วยโค้ดเงินสด');
    return c.amount;
  });
}

// Admin list with the codes decrypted.
async function list({ batch = null, limit = 300 } = {}) {
  const rows = batch == null
    ? await q.all('SELECT * FROM gift_codes ORDER BY id DESC LIMIT ?', limit)
    : await q.all('SELECT * FROM gift_codes WHERE batch = ? ORDER BY id', batch);
  return rows.map((c) => ({ ...c, code: decrypt(c.code_enc), expired: !!expired(c) }));
}

// Too many wrong codes in a row → wait. Kept in memory (one server process).
const attempts = new Map();
const LIMIT = 8;
const WINDOW_MS = 10 * 60 * 1000;
function tooManyTries(userId) {
  const a = attempts.get(userId);
  if (a && Date.now() - a.since > WINDOW_MS) { attempts.delete(userId); return false; }
  return !!a && a.n >= LIMIT;
}
function noteFailure(userId) {
  const a = attempts.get(userId);
  if (!a || Date.now() - a.since > WINDOW_MS) attempts.set(userId, { n: 1, since: Date.now() });
  else a.n++;
}
const clearFailures = (userId) => attempts.delete(userId);

module.exports = { GiftError, create, redeem, list, normalize, generate, tooManyTries, noteFailure, clearFailures };
