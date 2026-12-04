'use strict';
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');

const { q, getSetting, DATA_DIR, SCHEMA } = require('./db');
const { sessionSecret } = require('./lib/crypto');
const shop = require('./lib/shop');
const storage = require('./lib/storage');
const flash = require('./lib/flash');
const members = require('./lib/members');

// "<price> <old price> -23%" for a package/product/ID; only numbers go into the HTML.
function priceTag(sale, price, size) {
  const st = size ? ` style="font-size:${Number(size)}px"` : '';
  if (!sale || sale.sale_price >= price) return `<span class="price"${st}>${shop.baht(price)}</span>`;
  const pct = Math.round((1 - sale.sale_price / price) * 100);
  return `<span class="pricebox"><span class="price sale"${st}>${shop.baht(sale.sale_price)}</span><s class="was">${shop.baht(price)}</s><span class="off">-${pct}%</span></span>`;
}
const { seedAll } = require('./seed');

// Creates tables and the starting catalog on first run. Requests wait until this is done.
const ready = Promise.all([seedAll({ demo: process.env.DEMO === '1', promo: process.env.DEMO === '1' }), storage.init().catch((e) => console.error('เตรียมที่เก็บรูปใน Supabase ไม่สำเร็จ:', e.message))]);

const app = express();
app.ready = ready;
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
app.disable('x-powered-by');
app.locals.icon = require('./lib/icons').icon;
// ★★★★☆ with a readable label; n may be a decimal average.
app.locals.stars = (n, size = 16) => {
  const full = Math.round(Number(n) || 0);
  return `<span class="stars" style="font-size:${size}px" role="img" aria-label="${n} จาก 5 ดาว">${'★'.repeat(full)}<span class="off">${'★'.repeat(5 - full)}</span></span>`;
};
app.locals.thaiDate = (sqlDate, opts = { dateStyle: 'medium' }) => new Date(String(sqlDate).replace(' ', 'T') + (String(sqlDate).length > 10 ? 'Z' : 'T00:00:00+07:00'))
  .toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', ...opts });

// ---------- security headers ----------
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', ...(storage.origin ? [storage.origin] : [])],
      scriptSrc: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: null,
    },
  },
}));

app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '30d' }));
// /static/css/app.css?v=<last change> so browsers fetch the new file after an update.
const assetVersions = new Map();
app.locals.asset = (file) => {
  if (!assetVersions.has(file)) {
    let v = '0';
    try { v = Math.floor(fs.statSync(path.join(__dirname, '..', 'public', file)).mtimeMs).toString(36); } catch {}
    assetVersions.set(file, v);
  }
  return `/static/${file}?v=${assetVersions.get(file)}`;
};
app.use((req, res, next) => ready.then(() => next(), next));
app.get('/uploads/:folder(listings|banners)/:file', (req, res, next) => storage.send(req.params.folder, String(req.params.file), res).catch(next));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// ---------- sessions (stored in the database) ----------
class DbStore extends session.Store {
  get(sid, cb) {
    q.get('SELECT sess, expires FROM sessions WHERE sid = ?', sid)
      .then((row) => cb(null, row && row.expires >= Date.now() ? JSON.parse(row.sess) : null), cb);
  }
  set(sid, sess, cb = () => {}) {
    const expires = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + 86400000;
    q.run('INSERT INTO sessions(sid, sess, expires) VALUES (?,?,?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expires = excluded.expires', sid, JSON.stringify(sess), expires)
      .then(() => cb(null), cb);
  }
  destroy(sid, cb = () => {}) {
    q.run('DELETE FROM sessions WHERE sid = ?', sid).then(() => cb(null), cb);
  }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

app.use(session({
  store: new DbStore(),
  secret: sessionSecret,
  name: 'shop.sid',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === '1', maxAge: 1000 * 60 * 60 * 24 * 14 },
}));

// express-session sends the response headers before its own save finishes, so after a redirect the
// browser could ask for the next page before the session (login, flash message) is in the database
// and look signed out. Save first, then redirect.
app.use((req, res, next) => {
  const redirect = res.redirect.bind(res);
  res.redirect = (...args) => {
    if (!req.session || !req.session.save) return redirect(...args);
    req.session.save((err) => (err ? next(err) : redirect(...args)));
  };
  next();
});

// ---------- per-request locals ----------
app.use((req, res, next) => locals(req, res).then(() => next(), next));
async function locals(req, res) {
  // One query for the signed-in user and their cart size.
  const user = req.session.userId ? await q.get(`SELECT id, email, name, phone, role, balance, points, spent,
      (SELECT COALESCE(SUM(qty),0) FROM cart_items c WHERE c.user_id = users.id) AS cart_count,
      (SELECT COUNT(*) FROM tickets t WHERE t.user_id = users.id AND t.user_unread = 1) AS ticket_unread,
      (SELECT COUNT(*) FROM notifications n WHERE n.user_id = users.id AND n.read_at IS NULL) AS notif_unread FROM users WHERE id = ?`, req.session.userId) : null;
  if (req.session.userId && !user) delete req.session.userId;
  req.user = user || null;
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
  res.locals.user = req.user;
  res.locals.csrf = req.session.csrf;
  res.locals.baht = shop.baht;
  res.locals.shopName = getSetting('shop_name', 'GameTopup');
  res.locals.contactLine = getSetting('contact_line', '');
  res.locals.contactHours = getSetting('contact_hours', '');
  res.locals.cartCount = user ? user.cart_count : 0;
  res.locals.path = req.path;
  res.locals.nav = '';
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  // flash sale prices for any page that shows a price
  const sales = await flash.saleMap();
  res.locals.sales = sales;
  res.locals.saleOf = (refType, id) => sales.get(flash.key(refType, id)) || null;
  res.locals.priceTag = (refType, id, price, size = 0) => priceTag(sales.get(flash.key(refType, id)), price, size);
  const ann = getSetting('announce_on') === '1' && getSetting('announce_text');
  res.locals.announce = ann ? { text: getSetting('announce_text'), link: getSetting('announce_link'), id: crypto.createHash('sha1').update(ann + getSetting('announce_link')).digest('hex').slice(0, 10) } : null;
  res.locals.tierOf = members.tierOf;
  res.locals.wheelOn = getSetting('wheel_enabled', '0') === '1';
  res.locals.ORDER_STATUS = shop.ORDER_STATUS;
  res.locals.ITEM_STATUS = shop.ITEM_STATUS;
  req.flash = (type, text) => { req.session.flash = { type, text }; };
}

// CSRF check for every form post. Multipart routes run this after multer parses the body.
function csrfCheck(req, res, next) {
  const token = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (!token || token !== req.session.csrf) {
    return res.status(403).render('error', { title: 'หมดเวลา', message: 'ฟอร์มหมดอายุ กรุณาย้อนกลับแล้วลองใหม่อีกครั้ง' });
  }
  next();
}
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  if ((req.get('content-type') || '').startsWith('multipart/form-data')) return next();
  csrfCheck(req, res, next);
});
app.locals.csrfCheck = csrfCheck;

// ---------- routes ----------
app.use(require('./routes/store'));
app.use(require('./routes/account'));
app.use(require('./routes/support'));
app.use(require('./routes/wheel'));
app.use('/admin', require('./routes/admin'));

app.use((req, res) => res.status(404).render('error', { title: 'ไม่พบหน้านี้', message: 'ลิงก์อาจผิดหรือหน้านี้ถูกลบไปแล้ว' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err); // e.g. a late session-save error: let Express close the connection
  if (err instanceof shop.ShopError || err.code === 'LIMIT_FILE_SIZE' || err.userMessage) {
    req.flash('error', err.userMessage || (err.code === 'LIMIT_FILE_SIZE' ? 'ไฟล์ใหญ่เกิน 5 MB' : err.message));
    return res.redirect(req.get('referer') || '/');
  }
  // Database refused the data (a typo like an extra zero, a duplicate, something deleted meanwhile):
  // tell the person what to check instead of showing the "system error" page.
  const DB_MESSAGES = {
    22003: 'ตัวเลขที่กรอกมากเกินไป ตรวจตัวเลขอีกครั้ง',
    '22P02': 'ข้อมูลที่กรอกไม่ถูกต้อง ตรวจช่องตัวเลขอีกครั้ง',
    23502: 'กรอกข้อมูลให้ครบก่อนบันทึก',
    23503: 'ข้อมูลที่เลือกไม่มีอยู่แล้ว (อาจถูกลบไป) โหลดหน้าใหม่แล้วลองอีกครั้ง',
    23505: 'ข้อมูลนี้ซ้ำกับที่มีอยู่แล้ว',
    23514: 'ข้อมูลที่กรอกไม่ถูกต้อง',
  };
  if (req.method === 'POST' && DB_MESSAGES[err.code]) {
    console.error('ข้อมูลไม่ผ่าน:', err.code, err.message);
    req.flash('error', DB_MESSAGES[err.code]);
    return res.redirect(req.get('referer') || '/');
  }
  console.error(err);
  res.status(500).render('error', { title: 'เกิดข้อผิดพลาด', message: 'ระบบขัดข้องชั่วคราว ลองใหม่อีกครั้ง' });
});

// Cancel unpaid PromptPay orders and clear old sessions every minute.
setInterval(async () => {
  try {
    await ready;
    await shop.expireOrders();
    await q.run('DELETE FROM sessions WHERE expires < ?', Date.now());
    await require('./lib/notify').cleanup();
  } catch (e) { console.error('cleanup', e.message); }
}, 60000).unref();

const PORT = Number(process.env.PORT || 3000);
if (require.main === module) {
  ready.then(() => {
    app.listen(PORT, () => {
      console.log(`ร้านเปิดแล้วที่ http://localhost:${PORT} (ฐานข้อมูล schema "${SCHEMA}")`);
      if (fs.existsSync(path.join(DATA_DIR, 'ADMIN_LOGIN.txt'))) console.log('ข้อมูลเข้าสู่ระบบแอดมินอยู่ในไฟล์ ' + path.join(DATA_DIR, 'ADMIN_LOGIN.txt'));
      if (!getSetting('promptpay_id')) console.log('ยังไม่ได้ตั้ง PromptPay ID: ไปที่ /admin/settings');
    });
  }).catch((e) => {
    console.error('เชื่อมต่อฐานข้อมูลไม่ได้:', e.message);
    process.exit(1);
  });
}

module.exports = app;
