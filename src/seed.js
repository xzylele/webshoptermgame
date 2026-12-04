'use strict';
// Fills an empty database with the starting catalog and an admin account.
// Run `npm run seed -- --demo` to also add demo game IDs, test codes and a test customer.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const { q, tx, init, close, setSetting, getSetting, DATA_DIR } = require('./db');
const { encrypt } = require('./lib/crypto');

const B = (n) => Math.round(n * 100); // baht -> satang

const GAMES = [
  { slug: 'rov', name: 'ROV', short: 'RV', unit: 'คูปอง', uid: 'Player ID', pk: [['16', 15], ['40', 35], ['90', 79], ['230', 199], ['470', 399], ['950', 799], ['1,920', 1590], ['4,800', 3990]] },
  { slug: 'free-fire', name: 'Free Fire', short: 'FF', unit: 'เพชร', uid: 'UID', pk: [['50', 19], ['100', 35], ['310', 99], ['520', 169], ['1,060', 339], ['2,180', 679], ['5,600', 1690], ['สมาชิกรายสัปดาห์', 39]] },
  { slug: 'pubg-mobile', name: 'PUBG Mobile', short: 'PB', unit: 'UC', uid: 'Player ID', pk: [['60', 35], ['325', 169], ['660', 339], ['1,800', 849], ['3,850', 1690], ['8,100', 3390]] },
  { slug: 'genshin', name: 'Genshin Impact', short: 'GI', unit: 'Genesis Crystal', uid: 'UID', server: true, pk: [['60', 35], ['330', 179], ['1,090', 549], ['2,240', 1100], ['3,880', 1790], ['Blessing of the Welkin Moon', 179]] },
  { slug: 'valorant', name: 'Valorant', short: 'VL', unit: 'VP', uid: 'Riot ID', pk: [['475', 179], ['1,000', 349], ['2,050', 699], ['3,650', 1190], ['5,350', 1690], ['11,000', 3390]] },
  { slug: 'mobile-legends', name: 'Mobile Legends', short: 'ML', unit: 'Diamonds', uid: 'User ID', server: true, pk: [['86', 55], ['172', 109], ['257', 159], ['706', 429], ['2,195', 1290], ['Weekly Diamond Pass', 69]] },
  { slug: 'honkai-star-rail', name: 'Honkai: Star Rail', short: 'HS', unit: 'Oneiric Shard', uid: 'UID', server: true, pk: [['60', 35], ['330', 179], ['1,090', 549], ['Express Supply Pass', 179]] },
  { slug: 'roblox', name: 'Roblox', short: 'RB', unit: 'Robux', uid: 'Username', pk: [['400', 169], ['800', 339], ['1,700', 679], ['4,500', 1690]] },
];

const PRODUCTS = [
  { kind: 'item', title: 'Blox Fruits · ผลปีศาจ', subtitle: 'เลือกผลแจ้งในช่องหมายเหตุ', short: 'BF', tag: 'ส่งผ่านการเทรดในเกม', price: 99, delivery: 'manual', target: 'Roblox username และผลที่ต้องการ' },
  { kind: 'item', title: 'ROV · สกินกิจกรรม', subtitle: 'ส่งเป็นของขวัญ', short: 'RV', tag: 'ต้องเป็นเพื่อนในเกม 7 วัน', price: 149, delivery: 'manual', target: 'ชื่อในเกม ROV และสกินที่ต้องการ' },
  { kind: 'item', title: 'PUBG · Royale Pass', subtitle: 'เติมผ่าน Player ID', short: 'PB', tag: 'ส่งภายในวัน', price: 339, delivery: 'manual', target: 'Player ID ของ PUBG Mobile' },
  { kind: 'item', title: 'Pet Simulator · Huge Pet', subtitle: 'ส่งผ่าน Mailbox', short: 'PS', tag: 'ส่งภายใน 1 ชม.', price: 250, delivery: 'manual', target: 'Roblox username และ Pet ที่ต้องการ' },
  { kind: 'stream', title: 'Netflix Premium', subtitle: '4K · 1 จอ · 30 วัน', short: 'N', tag: 'ได้รหัสทันที', price: 199, delivery: 'code' },
  { kind: 'stream', title: 'Netflix Premium', subtitle: '4K · 1 จอ · 90 วัน', short: 'N', tag: 'คุ้มกว่า', price: 549, delivery: 'code' },
  { kind: 'stream', title: 'Disney+ Hotstar', subtitle: 'Premium · 30 วัน', short: 'D+', tag: 'ได้รหัสทันที', price: 129, delivery: 'code' },
  { kind: 'stream', title: 'Spotify Premium', subtitle: 'Individual · 1 เดือน', short: 'SP', tag: 'ได้โค้ดทันที', price: 89, delivery: 'code' },
  { kind: 'stream', title: 'YouTube Premium', subtitle: 'Family slot · 1 เดือน', short: 'YT', tag: 'แอดมินส่งคำเชิญ', price: 79, delivery: 'manual', target: 'อีเมล Google สำหรับรับคำเชิญ' },
  { kind: 'card', title: 'Google Play Gift Card', subtitle: 'มูลค่า ฿500', short: 'GP', tag: 'ได้โค้ดทันที', price: 500, delivery: 'code' },
  { kind: 'card', title: 'Steam Wallet', subtitle: 'มูลค่า ฿350', short: 'ST', tag: 'ได้โค้ดทันที', price: 360, delivery: 'code' },
  { kind: 'card', title: 'Garena Shells', subtitle: '100 Shells', short: 'GS', tag: 'ได้โค้ดทันที', price: 50, delivery: 'code' },
];

function randomPassword() {
  return crypto.randomBytes(9).toString('base64url');
}

async function seedCatalog() {
  return tx(async () => {
    if ((await q.get('SELECT COUNT(*) AS n FROM games')).n) return false;
    for (const [gi, g] of GAMES.entries()) {
      const id = await q.insert('INSERT INTO games(slug, name, short, unit, uid_label, needs_server, sort) VALUES (?,?,?,?,?,?,?)', g.slug, g.name, g.short, g.unit, g.uid, g.server ? 1 : 0, gi);
      for (const [i, [label, price]] of g.pk.entries()) await q.run('INSERT INTO packages(game_id, label, price, sort) VALUES (?,?,?,?)', id, label, B(price), i);
    }
    for (const [i, p] of PRODUCTS.entries()) {
      await q.run('INSERT INTO products(kind, title, subtitle, short, tag, price, delivery, target_label, sort) VALUES (?,?,?,?,?,?,?,?,?)',
        p.kind, p.title, p.subtitle, p.short, p.tag, B(p.price), p.delivery, p.target || null, i);
    }
    return true;
  });
}

async function seedSettings() {
  const defaults = {
    shop_name: 'GameTopup',
    promptpay_id: '',
    promptpay_name: '',
    contact_line: '',
    contact_hours: '10:00–24:00 ทุกวัน',
  };
  for (const [k, v] of Object.entries(defaults)) if (getSetting(k, null) === null) await setSetting(k, v);
}

// Creates the first admin. The password is written to data/ADMIN_LOGIN.txt, never printed.
async function seedAdmin() {
  if ((await q.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")).n) return null;
  const email = (process.env.ADMIN_EMAIL || 'admin@shop.local').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || randomPassword();
  await q.run("INSERT INTO users(email, name, password_hash, role) VALUES (?,?,?, 'admin')", email, 'แอดมิน', bcrypt.hashSync(password, 10));
  const file = path.join(DATA_DIR, 'ADMIN_LOGIN.txt');
  if (!process.env.ADMIN_PASSWORD) {
    fs.writeFileSync(file, `เข้าหลังบ้านที่ /login\nอีเมล: ${email}\nรหัสผ่าน: ${password}\nเปลี่ยนรหัสผ่านได้ที่หน้า บัญชีของฉัน แล้วลบไฟล์นี้ทิ้ง\n`, { mode: 0o600 });
  }
  return file;
}

async function seedDemo() {
  const rov = await q.get("SELECT id FROM games WHERE slug = 'rov'");
  const gi = await q.get("SELECT id FROM games WHERE slug = 'genshin'");
  const vl = await q.get("SELECT id FROM games WHERE slug = 'valorant'");
  if (!(await q.get('SELECT COUNT(*) AS n FROM listings')).n) {
    const L = [
      [rov.id, 'ไอดี ROV ฮีโร่ครบ สกินเยอะ', 'ฮีโร่ 112 · สกิน 156', [['ฮีโร่', '112 ตัว'], ['สกิน', '156 ชุด'], ['แรงก์สูงสุด', 'Conqueror'], ['ผูกกับ', 'Garena (อีเมล)']], 'เปลี่ยนเมล/เบอร์ได้,รับประกัน 7 วัน', 2490],
      [gi.id, 'ไอดี Genshin AR 60', '5 ดาว 14 ตัว · Asia', [['AR', '60'], ['ตัว 5 ดาว', '14 ตัว'], ['เซิร์ฟเวอร์', 'Asia'], ['ผูกกับ', 'อีเมล']], 'รับประกัน 7 วัน', 3290],
      [vl.id, 'ไอดี Valorant แรงก์ทอง', 'สกินปืน 23 · เอเจนต์ครบ', [['แรงก์', 'Gold 3'], ['สกินปืน', '23'], ['เอเจนต์', 'ครบ'], ['ผูกกับ', 'Riot (อีเมล)']], 'ไอดีมือหนึ่ง', 1890],
    ];
    for (const [g, t, s, specs, tags, price] of L) {
      await q.run("INSERT INTO listings(game_id, title, subtitle, specs, tags, price, cred_enc, status, description) VALUES (?,?,?,?,?,?,?, 'active', ?)",
        g, t, s, JSON.stringify(specs), tags, B(price), encrypt('อีเมล: demo-account@example.com\nรหัสผ่าน: (ตัวอย่าง)'), 'ไอดีตัวอย่างสำหรับทดสอบระบบ');
    }
  }
  for (const p of await q.all("SELECT id FROM products WHERE delivery = 'code'")) {
    if ((await q.get('SELECT COUNT(*) AS n FROM codes WHERE product_id = ?', p.id)).n) continue;
    for (let i = 0; i < 5; i++) await q.run('INSERT INTO codes(product_id, code_enc) VALUES (?, ?)', p.id, encrypt(`TEST-${p.id}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`));
  }
  // Sample costs (about 85% of the price) so the sales report can show profit.
  await q.run('UPDATE packages SET cost = CAST(ROUND(price * 0.85) AS INTEGER) WHERE cost IS NULL');
  await q.run('UPDATE products SET cost = CAST(ROUND(price * 0.8) AS INTEGER) WHERE cost IS NULL');
  await q.run('UPDATE listings SET cost = CAST(ROUND(price * 0.6) AS INTEGER) WHERE cost IS NULL');
  await q.run("INSERT INTO coupons(code, percent, max_discount) VALUES ('WELCOME5', 5, 10000) ON CONFLICT DO NOTHING");
  if (!(await q.get("SELECT id FROM users WHERE email = 'customer@shop.local'"))) {
    const pw = randomPassword();
    const id = await q.insert("INSERT INTO users(email, name, password_hash, balance) VALUES ('customer@shop.local', 'ลูกค้าทดสอบ', ?, ?)", bcrypt.hashSync(pw, 10), B(1000));
    await q.run("INSERT INTO wallet_tx(user_id, amount, kind, note) VALUES (?, ?, 'adjust', 'ยอดทดสอบ')", id, B(1000));
    fs.appendFileSync(path.join(DATA_DIR, 'ADMIN_LOGIN.txt'), `\nลูกค้าทดสอบ (ยอดเงิน ฿1,000)\nอีเมล: customer@shop.local\nรหัสผ่าน: ${pw}\n`);
  }
}

// Sample promotions for the demo shop (once): flash sales, banners, announcement, a gift code, some points.
async function seedDemoPromo() {
  if (getSetting('demo_promo_seeded') === '1') return;
  const members = require('./lib/members');
  const gifts = require('./lib/gifts');
  const spotify = await q.get("SELECT id, price FROM products WHERE title LIKE 'Spotify%' ORDER BY id LIMIT 1");
  const pkg = await q.get("SELECT p.id, p.price FROM packages p JOIN games g ON g.id = p.game_id WHERE g.slug = 'rov' ORDER BY p.price DESC LIMIT 1");
  const ins = "INSERT INTO flash_sales(ref_type, ref_id, sale_price, starts_at, ends_at, qty_limit, per_user) VALUES (?,?,?, now(), now() + interval '3 days', ?, ?)";
  if (spotify) await q.run(ins, 'product', spotify.id, Math.round(spotify.price * 0.7 / 100) * 100, 10, 2);
  if (pkg) await q.run(ins, 'package', pkg.id, Math.round(pkg.price * 0.85 / 100) * 100, null, null);
  await q.run("INSERT INTO banners(title, subtitle, link, button_text, style, sort) VALUES (?,?,?,?, 'orange', 1)",
    'Flash Sale ลดสูงสุด 30%', 'Spotify Premium และเติม ROV ราคาพิเศษ 3 วันเท่านั้น', '/#flash', 'ดู Flash Sale');
  await q.run("INSERT INTO banners(title, subtitle, link, button_text, style, sort) VALUES (?,?,?,?, 'dark', 2)",
    'ยิ่งซื้อ ยิ่งได้ส่วนลด', 'สะสมแต้มทุกการสั่งซื้อ เลื่อนระดับเป็น Silver, Gold, Diamond รับส่วนลดถาวร', '/account', 'ดูระดับสมาชิก');
  await setSetting('announce_text', 'ร้านทดลอง: กรอกโค้ด DEMO-GIFT-50 ที่หน้ากระเป๋าเงิน รับเงิน ฿50 ฟรี');
  await setSetting('announce_link', '/wallet');
  await setSetting('announce_on', '1');
  try { await gifts.create({ amount: B(50), maxUses: 1000, custom: 'DEMO-GIFT-50', batch: 'ร้านทดลอง' }); } catch {}
  const cust = await q.get("SELECT id FROM users WHERE email = 'customer@shop.local'");
  if (cust) await tx(() => members.addPoints(cust.id, 150, 'adjust', 'demo', 'แต้มทดลอง'));
  await setSetting('demo_promo_seeded', '1');
}

// Starter prizes for the lucky wheel (the wheel stays off until the admin turns it on). Added once.
async function seedWheel() {
  if (getSetting('wheel_seeded') === '1') return;
  if (!(await q.get('SELECT id FROM wheel_prizes LIMIT 1'))) {
    const prizes = [
      ['5 แต้ม', 'points', 5, null, 30], ['คูปอง 5%', 'coupon', 5, B(50), 15], ['10 แต้ม', 'points', 10, null, 20], ['เงิน ฿5', 'wallet', B(5), null, 6],
      ['30 แต้ม', 'points', 30, null, 8], ['ลองใหม่นะ', 'none', 0, null, 20], ['50 แต้ม', 'points', 50, null, 3], ['เงิน ฿20', 'wallet', B(20), null, 1],
    ];
    for (const [i, [label, kind, value, cap, weight]] of prizes.entries()) {
      await q.run('INSERT INTO wheel_prizes(label, kind, value, cap, weight, sort) VALUES (?,?,?,?,?,?)', label, kind, value, cap, weight, i);
    }
  }
  await setSetting('wheel_seeded', '1');
}

async function seedDemoWheel() {
  if (getSetting('demo_wheel_seeded') === '1') return;
  await setSetting('wheel_enabled', '1');
  await setSetting('demo_wheel_seeded', '1');
}

async function seedAll({ demo = false, promo = false } = {}) {
  await init();
  await seedSettings();
  const created = await seedCatalog();
  const adminFile = await seedAdmin();
  await seedWheel();
  if (demo) await seedDemo();
  await require('./lib/listings').backfill();
  if (demo && promo) await seedDemoPromo();
  if (demo && promo) await seedDemoWheel();
  return { created, adminFile };
}

module.exports = { seedAll };

if (require.main === module) {
  seedAll({ demo: process.argv.includes('--demo'), promo: process.argv.includes('--demo') }).then((r) => {
    console.log(r.created ? 'เพิ่มสินค้าตั้งต้นแล้ว' : 'มีสินค้าอยู่แล้ว ไม่ได้เพิ่มซ้ำ');
    if (r.adminFile) console.log('สร้างบัญชีแอดมินแล้ว ดูอีเมล/รหัสผ่านในไฟล์ ' + r.adminFile);
    if (process.argv.includes('--demo')) console.log('เพิ่มข้อมูลทดสอบแล้ว (ไอดีตัวอย่าง โค้ด TEST-... คูปอง WELCOME5 และลูกค้าทดสอบ)');
  }).catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(close);
}
