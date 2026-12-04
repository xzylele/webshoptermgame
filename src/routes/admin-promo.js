'use strict';
// Back office: promotions and loyalty — flash sales, home page banners + announcement bar,
// gift codes (cash vouchers) and member tiers / points. Mounted on the admin router (already admin-only).
const path = require('node:path');
const { q, tx, getSetting, setSetting } = require('../db');
const shop = require('../lib/shop');
const flash = require('../lib/flash');
const members = require('../lib/members');
const gifts = require('../lib/gifts');
const wheel = require('../lib/wheel');
const storage = require('../lib/storage');
const { imageUpload, saveImage, parseBaht } = require('../lib/web');

// datetime-local inputs are Bangkok time.
const fromLocal = (v) => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(String(v || ''))) return null;
  const d = new Date(v + ':00+07:00');
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const toLocal = (utc) => (utc ? new Date(String(utc).replace(' ', 'T') + 'Z').toLocaleString('sv-SE', { timeZone: 'Asia/Bangkok' }).slice(0, 16).replace(' ', 'T') : '');
const optInt = (v, min, max) => {
  if (v === undefined || String(v).trim() === '') return null;
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n) || n < min || n > max) throw new shop.ShopError(`ตัวเลขต้องอยู่ระหว่าง ${min}–${max}`);
  return n;
};
// Links an admin types: a page of this shop ("/...") or a web address.
function safeLink(v) {
  v = String(v || '').trim().slice(0, 300);
  if (!v) return '';
  if ((v.startsWith('/') && !v.startsWith('//')) || /^https?:\/\/[^\s]+$/i.test(v)) return v;
  throw new shop.ShopError('ลิงก์ต้องขึ้นต้นด้วย / (หน้าในร้าน) หรือ https://');
}

module.exports = function mount(router) {
  const back = (req, res, fallback) => res.redirect(req.get('referer') || fallback);
  const afterUpload = (req, res, next) => req.app.locals.csrfCheck(req, res, next);

  // ---------- flash sales ----------
  const ITEM_SQL = `
    SELECT 'package' AS ref_type, p.id AS ref_id, g.name || ' · ' || p.label AS title, p.price, g.sort AS s1, p.sort AS s2
      FROM packages p JOIN games g ON g.id = p.game_id WHERE p.active = 1 AND g.active = 1
    UNION ALL SELECT 'product', id, title || CASE WHEN subtitle <> '' THEN ' · ' || subtitle ELSE '' END, price, 1000, sort FROM products WHERE active = 1
    UNION ALL SELECT 'listing', id, 'ไอดี: ' || title, price, 2000, id FROM listings WHERE status = 'active'
    ORDER BY 1, 5, 6, 2`;
  const SALES_SQL = `
    SELECT f.*, COALESCE(g.name || ' · ' || p.label, pr.title, 'ไอดี: ' || l.title, '(ลบแล้ว)') AS title, COALESCE(p.price, pr.price, l.price) AS price,
      CASE WHEN f.active = 0 THEN 'off' WHEN f.ends_at <= now() THEN 'ended' WHEN f.starts_at > now() THEN 'soon'
           WHEN f.qty_limit IS NOT NULL AND f.sold >= f.qty_limit THEN 'soldout' ELSE 'live' END AS state
    FROM flash_sales f
    LEFT JOIN packages p ON f.ref_type = 'package' AND p.id = f.ref_id LEFT JOIN games g ON g.id = p.game_id
    LEFT JOIN products pr ON f.ref_type = 'product' AND pr.id = f.ref_id
    LEFT JOIN listings l ON f.ref_type = 'listing' AND l.id = f.ref_id
    ORDER BY (f.active = 1 AND f.ends_at > now()) DESC, f.starts_at DESC LIMIT 100`;

  // Another switched-on sale of the same item whose time overlaps [starts, ends) and hasn't ended.
  const overlapping = (refType, refId, starts, ends, exceptId = 0) => q.get(`SELECT id FROM flash_sales
    WHERE ref_type = ? AND ref_id = ? AND active = 1 AND id <> ? AND ends_at > now() AND starts_at < ?::timestamptz AND ends_at > ?::timestamptz`,
  refType, refId, exceptId, String(ends).includes('T') ? ends : ends + 'Z', String(starts).includes('T') ? starts : starts + 'Z');

  router.get('/flash', async (req, res) => {
    const [rows, items] = await Promise.all([q.all(SALES_SQL), q.all(ITEM_SQL)]);
    const now = Date.now();
    res.render('admin/flash', {
      section: 'flash', rows, items, toLocal,
      defStart: toLocal(new Date(now).toISOString().slice(0, 19).replace('T', ' ')),
      defEnd: toLocal(new Date(now + 24 * 3600e3).toISOString().slice(0, 19).replace('T', ' ')),
    });
  });

  router.post('/flash', async (req, res) => {
    const b = req.body;
    const [refType, refIdStr] = String(b.item || '').split(':');
    const info = ['package', 'product', 'listing'].includes(refType) ? await shop.resolveRef(refType, Number(refIdStr), new Map()) : null;
    if (!info) throw new shop.ShopError('เลือกสินค้า');
    const price = parseBaht(b.sale_price);
    if (!Number.isFinite(price) || price <= 0) throw new shop.ShopError('ใส่ราคา Flash Sale');
    if (price >= info.price) throw new shop.ShopError(`ราคา Flash Sale ต้องต่ำกว่าราคาปกติ (${shop.baht(info.price)})`);
    const starts = fromLocal(b.starts_at); const ends = fromLocal(b.ends_at);
    if (!starts || !ends) throw new shop.ShopError('ใส่วันเวลาเริ่มและจบ');
    if (ends <= starts) throw new shop.ShopError('เวลาจบต้องหลังเวลาเริ่ม');
    if (new Date(ends) <= new Date()) throw new shop.ShopError('เวลาจบต้องเป็นเวลาในอนาคต');
    if (await overlapping(refType, info.refId, starts, ends)) throw new shop.ShopError(`"${info.title}" มี Flash Sale ที่เวลาซ้อนกันอยู่แล้ว ปิดหรือลบอันเดิมก่อน หรือตั้งเวลาไม่ให้ทับกัน`);
    await q.run('INSERT INTO flash_sales(ref_type, ref_id, sale_price, starts_at, ends_at, qty_limit, per_user) VALUES (?,?,?,?,?,?,?)',
      refType, info.refId, price, starts, ends, optInt(b.qty_limit, 1, 100000), optInt(b.per_user, 1, 1000));
    flash.invalidate();
    req.flash('ok', `ตั้ง Flash Sale "${info.title}" ราคา ${shop.baht(price)} แล้ว`);
    res.redirect('/admin/flash');
  });

  router.post('/flash/:id/toggle', async (req, res) => {
    const f = await q.get('SELECT * FROM flash_sales WHERE id = ?', Number(req.params.id));
    if (!f) throw new shop.ShopError('ไม่พบ Flash Sale นี้');
    if (!f.active && (await overlapping(f.ref_type, f.ref_id, f.starts_at, f.ends_at, f.id))) {
      throw new shop.ShopError('สินค้านี้มี Flash Sale อื่นที่เวลาซ้อนกันเปิดอยู่ ปิดอันนั้นก่อน');
    }
    await q.run('UPDATE flash_sales SET active = 1 - active WHERE id = ?', f.id);
    flash.invalidate();
    back(req, res, '/admin/flash');
  });

  router.post('/flash/:id/delete', async (req, res) => {
    const r = await q.run('DELETE FROM flash_sales WHERE id = ? AND sold = 0', Number(req.params.id));
    flash.invalidate();
    req.flash(r.changes ? 'ok' : 'error', r.changes ? 'ลบ Flash Sale แล้ว' : 'Flash Sale ที่มีคนซื้อแล้วลบไม่ได้ ใช้ปุ่ม "ปิด" แทน');
    back(req, res, '/admin/flash');
  });

  // ---------- banners + announcement bar ----------
  const bannerUpload = imageUpload();
  router.get('/banners', async (req, res) => {
    const rows = await q.all('SELECT * FROM banners ORDER BY active DESC, sort, id');
    const edit = req.query.edit ? rows.find((r) => r.id === Number(req.query.edit)) : null;
    res.render('admin/banners', {
      section: 'banners', rows, edit, toLocal,
      ann: { on: getSetting('announce_on') === '1', text: getSetting('announce_text'), link: getSetting('announce_link') },
    });
  });

  router.post('/announce', async (req, res) => {
    const text = String(req.body.text || '').trim().slice(0, 160);
    await setSetting('announce_text', text);
    await setSetting('announce_link', safeLink(req.body.link));
    await setSetting('announce_on', req.body.on === '1' && text ? '1' : '0');
    req.flash('ok', req.body.on === '1' && text ? 'เปิดป้ายประกาศแล้ว' : 'ปิดป้ายประกาศแล้ว');
    res.redirect('/admin/banners');
  });

  router.post(['/banners/new', '/banners/:id'], bannerUpload.single('image'), afterUpload, async (req, res) => {
    const id = req.params.id ? Number(req.params.id) : null;
    const old = id ? await q.get('SELECT * FROM banners WHERE id = ?', id) : null;
    if (id && !old) throw new shop.ShopError('ไม่พบแบนเนอร์นี้');
    const b = req.body;
    const title = String(b.title || '').trim().slice(0, 80);
    if (!title) throw new shop.ShopError('ใส่หัวข้อแบนเนอร์');
    const starts = fromLocal(b.starts_at); const ends = fromLocal(b.ends_at);
    if (starts && ends && ends <= starts) throw new shop.ShopError('เวลาจบต้องหลังเวลาเริ่ม');
    const link = safeLink(b.link);
    let image = old ? old.image : null;
    const drop = [];
    if (req.file) { if (image) drop.push(image); image = await saveImage('banners', req.file); }
    else if (b.remove_image && image) { drop.push(image); image = null; }
    const vals = [title, String(b.subtitle || '').trim().slice(0, 160), link, String(b.button_text || '').trim().slice(0, 30), image,
      ['orange', 'dark', 'light'].includes(b.style) ? b.style : 'orange', optInt(b.sort, -1000, 1000) || 0, b.active === '1' ? 1 : 0, starts, ends];
    if (old) await q.run('UPDATE banners SET title=?, subtitle=?, link=?, button_text=?, image=?, style=?, sort=?, active=?, starts_at=?, ends_at=? WHERE id = ?', ...vals, id);
    else await q.run('INSERT INTO banners(title, subtitle, link, button_text, image, style, sort, active, starts_at, ends_at) VALUES (?,?,?,?,?,?,?,?,?,?)', ...vals);
    await storage.remove('banners', drop);
    req.flash('ok', 'บันทึกแบนเนอร์แล้ว');
    res.redirect('/admin/banners');
  });

  router.post('/banners/:id/toggle', async (req, res) => {
    await q.run('UPDATE banners SET active = 1 - active WHERE id = ?', Number(req.params.id));
    back(req, res, '/admin/banners');
  });

  router.post('/banners/:id/delete', async (req, res) => {
    const b = await q.get('SELECT * FROM banners WHERE id = ?', Number(req.params.id));
    if (b) {
      await q.run('DELETE FROM banners WHERE id = ?', b.id);
      if (b.image) await storage.remove('banners', b.image);
    }
    req.flash('ok', 'ลบแบนเนอร์แล้ว');
    res.redirect('/admin/banners');
  });

  // ---------- gift codes ----------
  router.get('/gifts', async (req, res) => {
    const batch = req.query.batch != null ? String(req.query.batch) : null;
    const [rows, batches, totals] = await Promise.all([
      gifts.list({ batch }),
      q.all(`SELECT batch, COUNT(*) AS n, SUM(amount * max_uses) AS value, SUM(uses) AS used, MAX(created_at) AS at
        FROM gift_codes GROUP BY batch ORDER BY MAX(created_at) DESC LIMIT 30`),
      q.get(`SELECT COALESCE(SUM(amount * (max_uses - uses)) FILTER (WHERE active = 1 AND (expires_at IS NULL OR expires_at >= to_char(now() AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM-DD'))), 0) AS open,
        (SELECT COALESCE(SUM(amount), 0) FROM gift_redemptions) AS redeemed FROM gift_codes`),
    ]);
    res.render('admin/gifts', { section: 'gifts', rows, batches, totals, batch, made: req.session.giftsMade || null });
    delete req.session.giftsMade;
  });

  router.post('/gifts', async (req, res) => {
    const b = req.body;
    const amount = parseBaht(b.amount);
    const batch = String(b.batch || '').trim() || `ชุด ${new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'short', timeStyle: 'short' })}`;
    let codes;
    try {
      codes = await gifts.create({ amount, count: b.count || 1, maxUses: b.max_uses || 1, expiresAt: b.expires_at || null, batch, custom: b.mode === 'custom' ? b.custom : '' });
    } catch (e) {
      if (e instanceof gifts.GiftError) throw new shop.ShopError(e.message);
      throw e;
    }
    req.session.giftsMade = codes.length;
    req.flash('ok', `สร้างโค้ดเงินสด ${codes.length} โค้ด มูลค่าโค้ดละ ${shop.baht(amount)} แล้ว`);
    res.redirect('/admin/gifts?batch=' + encodeURIComponent(batch));
  });

  router.post('/gifts/:id/toggle', async (req, res) => {
    await q.run('UPDATE gift_codes SET active = 1 - active WHERE id = ?', Number(req.params.id));
    back(req, res, '/admin/gifts');
  });

  router.get('/gifts.csv', async (req, res) => {
    const batch = req.query.batch != null ? String(req.query.batch) : null;
    const rows = await gifts.list({ batch, limit: 100000 });
    const cell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@]/.test(s) && !/^GT-/.test(s)) s = "'" + s; // no spreadsheet formulas
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [['โค้ด', 'มูลค่า (บาท)', 'ใช้ได้กี่คน', 'ใช้ไปแล้ว', 'หมดอายุ', 'สถานะ', 'ชุด']]
      .concat(rows.map((c) => [c.code, (c.amount / 100).toFixed(2), c.max_uses, c.uses, c.expires_at || '', c.active ? 'ใช้ได้' : 'ปิด', c.batch]));
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="gift-codes.csv"`);
    res.send('﻿' + lines.map((l) => l.map(cell).join(',')).join('\r\n'));
  });

  // ---------- member tiers & points ----------
  router.get('/members', async (req, res) => {
    const [top, stats] = await Promise.all([
      q.all("SELECT id, name, email, spent, points FROM users WHERE role = 'user' ORDER BY spent DESC, id LIMIT 20"),
      q.get("SELECT COALESCE(SUM(points),0) AS points, COUNT(*) FILTER (WHERE points > 0) AS holders FROM users WHERE role = 'user'"),
    ]);
    const tierList = members.tiers();
    const counts = await q.all("SELECT spent FROM users WHERE role = 'user'").then((rows) => {
      const c = tierList.map(() => 0);
      for (const r of rows) c[members.tierOf(r.spent).index]++;
      return c;
    });
    res.render('admin/members', { section: 'members', tiers: tierList, counts, pc: members.pointsConfig(), top, stats, tierOf: members.tierOf });
  });

  router.post('/members', async (req, res) => {
    const b = req.body;
    const list = [];
    for (let i = 0; i < 6; i++) {
      const name = String(b[`tier_name_${i}`] || '').trim().slice(0, 20);
      if (!name) continue;
      const min = i === 0 ? 0 : parseBaht(b[`tier_min_${i}`]);
      const percent = Number(b[`tier_pct_${i}`] || 0);
      if (!Number.isFinite(min)) throw new shop.ShopError(`ยอดซื้อของระดับ ${name} ไม่ถูกต้อง`);
      if (!(percent >= 0 && percent <= 50)) throw new shop.ShopError('ส่วนลดสมาชิกต้องอยู่ระหว่าง 0–50%');
      list.push({ name, min, percent });
    }
    if (!list.length) throw new shop.ShopError('ต้องมีอย่างน้อย 1 ระดับ');
    if (new Set(list.map((t) => t.min)).size !== list.length) throw new shop.ShopError('ยอดซื้อของแต่ละระดับต้องไม่ซ้ำกัน');
    const value = parseBaht(b.points_value);
    const earn = Number(b.points_earn_baht);
    if (!(earn >= 1 && earn <= 100000)) throw new shop.ShopError('ยอดซื้อต่อ 1 แต้ม ต้องอยู่ระหว่าง 1–100,000 บาท');
    if (!Number.isFinite(value) || value < 1 || value > 100000) throw new shop.ShopError('มูลค่าแต้มต้องอย่างน้อย 0.01 บาท');
    await setSetting('member_tiers', JSON.stringify(list));
    await setSetting('points_enabled', b.points_enabled === '1' ? '1' : '0');
    await setSetting('points_earn_baht', String(Math.trunc(earn)));
    await setSetting('points_value', String(value));
    await setSetting('points_min_redeem', String(optInt(b.points_min_redeem, 0, 1000000) ?? 0));
    await setSetting('points_max_percent', String(optInt(b.points_max_percent, 1, 100) ?? 50));
    req.flash('ok', 'บันทึกระดับสมาชิกและแต้มแล้ว');
    res.redirect('/admin/members');
  });

  // ---------- lucky wheel ----------
  router.get('/wheel', async (req, res) => {
    const [list, stats] = await Promise.all([
      q.all('SELECT * FROM wheel_prizes ORDER BY active DESC, sort, id'),
      q.get(`SELECT COUNT(*) AS spins,
          COUNT(*) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Bangkok')::date = (now() AT TIME ZONE 'Asia/Bangkok')::date) AS today,
          COUNT(DISTINCT user_id) AS players, COALESCE(SUM(cost_points), 0) AS points_in,
          COALESCE(SUM(value) FILTER (WHERE kind = 'points'), 0) AS points_out,
          COALESCE(SUM(value) FILTER (WHERE kind = 'wallet'), 0) AS wallet_out,
          COUNT(*) FILTER (WHERE kind = 'coupon') AS coupons
        FROM wheel_spins`),
    ]);
    const usedCoupons = (await q.get("SELECT COUNT(*) AS n FROM coupons WHERE code LIKE 'SPIN-%' AND uses > 0")).n;
    res.render('admin/wheel', { section: 'wheel', list, stats, usedCoupons, cfg: wheel.config(), KINDS: wheel.KINDS, MAX: wheel.MAX_PRIZES, pc: members.pointsConfig() });
  });

  router.post('/wheel', async (req, res) => {
    const b = req.body;
    const rows = [];
    for (let i = 0; i < wheel.MAX_PRIZES; i++) {
      const label = String(b[`label_${i}`] || '').trim().slice(0, 16);
      const id = Number(b[`id_${i}`]) || null;
      if (!label) { if (id) rows.push({ id, remove: true }); continue; }
      const kind = String(b[`kind_${i}`] || '');
      if (!wheel.KINDS[kind]) throw new shop.ShopError(`เลือกชนิดรางวัลของ "${label}"`);
      let value = 0;
      let cap = null;
      if (kind === 'points') value = optInt(b[`value_${i}`], 1, 1000000);
      if (kind === 'wallet') {
        value = parseBaht(b[`value_${i}`]);
        if (!Number.isFinite(value) || value < 100 || value > 1000000) throw new shop.ShopError(`เงินรางวัลของ "${label}" ต้องอยู่ระหว่าง ฿1–฿10,000`);
      }
      if (kind === 'coupon') {
        value = optInt(b[`value_${i}`], 1, 90);
        const c = String(b[`cap_${i}`] || '').trim();
        if (c) {
          cap = parseBaht(c);
          if (!Number.isFinite(cap) || cap < 100) throw new shop.ShopError(`ส่วนลดสูงสุดของ "${label}" ไม่ถูกต้อง`);
        }
      }
      if (kind !== 'none' && !value) throw new shop.ShopError(`ใส่มูลค่ารางวัลของ "${label}"`);
      const weight = optInt(b[`weight_${i}`], 0, 100000) ?? 0;
      const stock = optInt(b[`stock_${i}`], 0, 10000000);
      rows.push({ id, label, kind, value, cap, weight, stock, active: b[`active_${i}`] === '1' ? 1 : 0, sort: i });
    }
    const live = rows.filter((r) => !r.remove && r.active);
    const cost = optInt(b.wheel_cost, 1, 100000);
    if (!cost) throw new shop.ShopError('ใส่จำนวนแต้มที่ใช้หมุนต่อครั้ง');
    const enabled = b.wheel_enabled === '1';
    if (enabled && live.length < 2) throw new shop.ShopError('ต้องมีรางวัลที่เปิดใช้อย่างน้อย 2 ช่องจึงเปิดกงล้อได้');
    if (enabled && !live.some((r) => r.weight > 0)) throw new shop.ShopError('ต้องมีรางวัลที่มีโอกาสออกมากกว่า 0');
    await tx(async () => {
      for (const r of rows) {
        if (r.remove) await q.run('DELETE FROM wheel_prizes WHERE id = ?', r.id);
        else if (r.id) await q.run('UPDATE wheel_prizes SET label=?, kind=?, value=?, cap=?, weight=?, stock=?, active=?, sort=? WHERE id = ?', r.label, r.kind, r.value, r.cap, r.weight, r.stock, r.active, r.sort, r.id);
        else await q.run('INSERT INTO wheel_prizes(label, kind, value, cap, weight, stock, active, sort) VALUES (?,?,?,?,?,?,?,?)', r.label, r.kind, r.value, r.cap, r.weight, r.stock, r.active, r.sort);
      }
    });
    await setSetting('wheel_enabled', enabled ? '1' : '0');
    await setSetting('wheel_cost', String(cost));
    await setSetting('wheel_free_per_day', String(optInt(b.wheel_free_per_day, 0, 10) ?? 0));
    await setSetting('wheel_free_needs_order', b.wheel_free_needs_order === '1' ? '1' : '0');
    await setSetting('wheel_max_per_day', String(optInt(b.wheel_max_per_day, 1, 1000) ?? 10));
    req.flash('ok', enabled ? 'บันทึกแล้ว กงล้อเปิดให้ลูกค้าหมุนแล้ว' : 'บันทึกแล้ว (กงล้อยังปิดอยู่)');
    res.redirect('/admin/wheel');
  });

  router.post('/users/:id/points', async (req, res) => {
    const sign = req.body.dir === 'minus' ? -1 : 1;
    const pts = optInt(req.body.points, 1, 10000000);
    const note = String(req.body.note || '').trim().slice(0, 200);
    if (!pts) throw new shop.ShopError('ระบุจำนวนแต้ม');
    if (!note) throw new shop.ShopError('ระบุเหตุผลการปรับแต้ม');
    await tx(async () => {
      const u = await q.get('SELECT points FROM users WHERE id = ?', Number(req.params.id));
      if (!u) throw new shop.ShopError('ไม่พบลูกค้า');
      if (sign < 0 && u.points < pts) throw new shop.ShopError('แต้มไม่พอให้หัก');
      await members.addPoints(Number(req.params.id), sign * pts, 'adjust', 'admin:' + req.user.id, note);
    });
    await require('../lib/notify').add(Number(req.params.id), 'points', `ร้าน${sign < 0 ? 'หัก' : 'เพิ่ม'}แต้ม ${pts.toLocaleString()} แต้ม: ${note}`, '/account');
    await require('../lib/audit').log(req, 'points', `user:${Number(req.params.id)}`, `${sign < 0 ? '-' : '+'}${pts} แต้ม · ${note}`);
    req.flash('ok', 'ปรับแต้มแล้ว');
    back(req, res, '/admin/users');
  });
};

module.exports.fromLocal = fromLocal;
module.exports.toLocal = toLocal;
module.exports.safeLink = safeLink;
