'use strict';
// Storefront: home, game ID pages, search, cart and checkout.
const { q } = require('../db');
const shop = require('../lib/shop');
const reviews = require('../lib/reviews');
const flash = require('../lib/flash');
const saved = require('../lib/saved');
const listings = require('../lib/listings');
const recommend = require('../lib/recommend');
const { asyncRouter, requireUser } = require('../lib/web');

const router = asyncRouter();

const CATS = [
  { id: 'id', label: 'ไอดีเกม' },
  { id: 'item', label: 'ไอเทมเกม' },
  { id: 'stream', label: 'โค้ดสตรีมมิ่ง' },
  { id: 'card', label: 'บัตรเติมเงิน' },
];

const withStock = (stock) => (p) => {
  const left = p.delivery === 'code' ? stock.get(p.id) || 0 : null;
  return { ...p, stock: left, soldOut: p.delivery === 'code' && left === 0 };
};

async function productCards(kind) {
  const [rows, stock] = await Promise.all([await q.all('SELECT * FROM products WHERE kind = ? AND active = 1 ORDER BY sort, id', kind), await shop.codeStock()]);
  return rows.map(withStock(stock));
}

// Running flash sales as cards for the home page, plus ones starting within a day.
async function flashCards() {
  const [running, soon] = await Promise.all([
    flash.running(),
    q.all("SELECT * FROM flash_sales WHERE active = 1 AND starts_at > now() AND starts_at < now() + interval '1 day' ORDER BY starts_at LIMIT 4"),
  ]);
  const sales = await flash.saleMap();
  const out = { live: [], soon: [], endsAt: null };
  for (const s of running.slice(0, 12)) {
    const info = await shop.resolveRef(s.ref_type, s.ref_id, sales);
    if (!info || !info.available || !info.flash || info.flash.id !== s.id) continue;
    out.live.push(info);
  }
  for (const s of soon) {
    const info = await shop.resolveRef(s.ref_type, s.ref_id, new Map());
    if (info && info.available) out.soon.push({ ...info, salePrice: s.sale_price, startsAt: s.starts_at });
  }
  out.endsAt = out.live.length ? out.live.map((i) => i.flash.endsAt).sort()[0] : null;
  return out;
}

const activeBanners = () => q.all(`SELECT * FROM banners WHERE active = 1 AND (starts_at IS NULL OR starts_at <= now())
  AND (ends_at IS NULL OR ends_at > now()) ORDER BY sort, id LIMIT 8`);

router.get('/', async (req, res) => {
  const games = await q.all('SELECT * FROM games WHERE active = 1 ORDER BY sort, id');
  const game = games.find((g) => g.slug === req.query.game) || games[0] || null;
  const cat = CATS.some((c) => c.id === req.query.cat) ? req.query.cat : 'id';
  const idFilter = listings.parseFilter(req.query, games);
  const [packages, items, shopRating, productRatings, gameRating, idRating, latestReviews, flashSale, banners, savedTargets] = await Promise.all([
    game ? await q.all('SELECT * FROM packages WHERE game_id = ? AND active = 1 ORDER BY sort, id', game.id) : [],
    cat === 'id' ? listings.search(idFilter) : productCards(cat),
    await reviews.shopStats(),
    await reviews.productStats(),
    game ? await reviews.statsWhere("kind = 'topup' AND game_id = ?", game.id) : null,
    await reviews.statsWhere("kind = 'listing'"),
    await reviews.list({ limit: 6, withComment: true }),
    flashCards(),
    activeBanners(),
    saved.forUser(req.user && req.user.id),
  ]);
  const [idOptions, topSellers] = await Promise.all([
    cat === 'id' ? listings.options(idFilter.game && idFilter.game.id) : null,
    recommend.topSellers({ limit: 8 }),
  ]);
  const navCat = req.query.cat ? cat : req.query.game ? 'topup' : 'home';
  res.render('home', {
    nav: 'home', navCat, games, game, packages, cats: CATS, cat, items, unitOf: (p) => /^[\d,]+$/.test(p.label) ? `${p.label} ${game.unit}` : p.label,
    shopRating, productRatings, gameRating, idRating, latestReviews, flashSale, banners, pickPkg: Number(req.query.pkg) || null, savedTargets,
    idFilter, idOptions, idFiltered: listings.isFiltered(idFilter), SORTS: listings.SORTS, PRICES: listings.PRICES, topSellers,
  });
});

router.get('/listing/:id', async (req, res) => {
  const l = await q.get('SELECT l.*, g.name AS game_name, g.short, g.slug FROM listings l JOIN games g ON g.id = l.game_id WHERE l.id = ?', Number(req.params.id) || 0);
  if (!l || !['active', 'reserved', 'sold'].includes(l.status)) return res.status(404).render('error', { title: 'ไม่พบไอดีนี้', message: 'ไอดีนี้อาจถูกขายหรือนำออกแล้ว' });
  const [related, idRating, idReviews] = await Promise.all([
    await q.all("SELECT l.*, g.short FROM listings l JOIN games g ON g.id = l.game_id WHERE l.status = 'active' AND l.id != ? ORDER BY (l.game_id = ?) DESC, l.id DESC LIMIT 4", l.id, l.game_id),
    await reviews.statsWhere("kind = 'listing'"),
    await reviews.list({ where: "r.kind = 'listing'", limit: 3, withComment: true }),
  ]);
  res.render('listing', {
    nav: 'id', idRating, idReviews, related: related.map((r) => ({ ...r, images: JSON.parse(r.images) })),
    l: { ...l, specs: JSON.parse(l.specs), images: JSON.parse(l.images), tags: l.tags.split(',').map((s) => s.trim()).filter(Boolean) },
  });
});

router.get('/search', async (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 60);
  if (!term) return res.render('search', { term, games: [], products: [], listings: [] });
  const like = `%${term}%`;
  const [games, products, listings, stock] = await Promise.all([
    await q.all('SELECT * FROM games WHERE active = 1 AND (name ILIKE ? OR slug ILIKE ?) ORDER BY sort', like, like),
    await q.all('SELECT * FROM products WHERE active = 1 AND (title ILIKE ? OR subtitle ILIKE ?) ORDER BY kind, sort', like, like),
    await q.all(`SELECT l.*, g.short FROM listings l JOIN games g ON g.id = l.game_id
      WHERE l.status = 'active' AND (l.title ILIKE ? OR l.subtitle ILIKE ? OR g.name ILIKE ?) ORDER BY l.id DESC LIMIT 30`, like, like, like),
    await shop.codeStock(),
  ]);
  res.render('search', { term, games, products: products.map(withStock(stock)), listings: listings.map((l) => ({ ...l, images: JSON.parse(l.images) })) });
});

// ---------- buying ----------
function lineFromBody(body) {
  return {
    refType: String(body.ref_type),
    refId: Number(body.ref_id),
    qty: Number(body.qty) || 1,
    target: body.target,
    server: body.server,
  };
}

// Direct "pay now" for a single top-up package or product (skips the cart).
router.post('/buy', requireUser, async (req, res) => {
  const line = lineFromBody(req.body);
  if (!['package', 'product', 'listing'].includes(line.refType)) throw new shop.ShopError('เลือกสินค้าก่อน');
  if (req.body.action === 'cart') {
    await shop.addToCart(req.user.id, line.refType, line.refId, line);
    req.flash('ok', 'ใส่ตะกร้าแล้ว');
    return res.redirect(req.get('referer') || '/cart');
  }
  const orderId = await shop.createOrder(req.user.id, [line], req.body.method, null);
  res.redirect(req.body.method === 'wallet' ? `/orders/${orderId}` : `/orders/${orderId}/pay`);
});

router.post('/cart/add', requireUser, async (req, res) => {
  const line = lineFromBody(req.body);
  await shop.addToCart(req.user.id, line.refType, line.refId, line);
  if (req.body.action === 'buy') return res.redirect('/cart');
  req.flash('ok', 'ใส่ตะกร้าแล้ว');
  res.redirect(req.get('referer') || '/cart');
});

router.get('/cart', requireUser, async (req, res) => {
  const lines = await shop.cartLines(req.user.id);
  const p = await shop.quote(req.user.id, lines.filter((l) => l.available), { couponCode: req.session.coupon, usePoints: !!req.session.usePoints });
  if (req.session.coupon && p.coupon.error) {
    res.locals.flash = res.locals.flash || { type: 'error', text: p.coupon.error };
    delete req.session.coupon;
  }
  const suggest = await recommend.alsoBought(lines.filter((l) => !l.missing), { userId: req.user.id, limit: 4 });
  res.render('cart', { nav: 'cart', lines, p, suggest, savedTargets: await saved.forUser(req.user.id), scopeOf: saved.scopeOf, coupon: p.coupon.error ? null : p.coupon.code, usePoints: !!req.session.usePoints });
});

router.post('/cart/points', requireUser, (req, res) => {
  req.session.usePoints = req.body.use === '1';
  res.redirect('/cart');
});

router.post('/cart/update', requireUser, async (req, res) => {
  const ci = await q.get('SELECT * FROM cart_items WHERE id = ? AND user_id = ?', Number(req.body.id), req.user.id);
  if (ci) {
    const info = await shop.resolveRef(ci.ref_type, ci.ref_id);
    let qty = Number(req.body.qty) || ci.qty;
    if (req.body.step) qty = ci.qty + Number(req.body.step);
    qty = Math.max(1, Math.min(qty, info ? Math.max(info.maxQty, 1) : 1));
    const target = req.body.target !== undefined ? String(req.body.target).trim().slice(0, 100) : ci.target;
    const server = req.body.server !== undefined ? String(req.body.server).trim().slice(0, 50) : ci.server;
    await q.run('UPDATE cart_items SET qty = ?, target = ?, server = ? WHERE id = ?', qty, target, server, ci.id);
  }
  res.redirect('/cart');
});

router.post('/cart/remove', requireUser, async (req, res) => {
  await q.run('DELETE FROM cart_items WHERE id = ? AND user_id = ?', Number(req.body.id), req.user.id);
  res.redirect('/cart');
});

router.post('/cart/coupon', requireUser, async (req, res) => {
  const code = String(req.body.code || '').trim();
  if (!code || req.body.remove) {
    delete req.session.coupon;
    return res.redirect('/cart');
  }
  const lines = (await shop.cartLines(req.user.id)).filter((l) => l.available);
  const base = await shop.quote(req.user.id, lines);
  const c = await shop.couponDiscount(code, base.subtotal - base.tierDiscount, req.user.id);
  if (c.error) req.flash('error', c.error);
  else { req.session.coupon = c.code; req.flash('ok', `ใช้โค้ด ${c.code} ลด ${shop.baht(c.discount)}`); }
  res.redirect('/cart');
});

router.post('/checkout', requireUser, async (req, res) => {
  // Save any UID / server typed on the cart page before checking out.
  for (const [k, v] of Object.entries(req.body)) {
    const m = /^(target|server)_(\d+)$/.exec(k);
    if (m) await q.run(`UPDATE cart_items SET ${m[1]} = ? WHERE id = ? AND user_id = ?`, String(v).trim().slice(0, 100), Number(m[2]), req.user.id);
  }
  const lines = await shop.cartLines(req.user.id);
  if (lines.some((l) => !l.available)) throw new shop.ShopError('มีสินค้าในตะกร้าที่หมดแล้ว ลบออกก่อนชำระเงิน');
  const expect = /^\d+$/.test(String(req.body.expect || '')) ? Number(req.body.expect) : null;
  const orderId = await shop.createOrder(req.user.id, lines.map((l) => ({ refType: l.ref_type, refId: l.ref_id, qty: l.qty, target: l.target, server: l.server })), req.body.method,
    { couponCode: req.session.coupon, usePoints: !!req.session.usePoints, expectTotal: expect });
  await q.run('DELETE FROM cart_items WHERE user_id = ?', req.user.id);
  delete req.session.coupon;
  delete req.session.usePoints;
  res.redirect(req.body.method === 'wallet' ? `/orders/${orderId}` : `/orders/${orderId}/pay`);
});

// ---------- public reviews ----------
const REVIEW_KINDS = [{ id: 'all', label: 'ทั้งหมด' }, ...Object.entries(reviews.KIND_LABEL).map(([id, label]) => ({ id, label }))];
router.get('/reviews', async (req, res) => {
  const kind = REVIEW_KINDS.some((k) => k.id === req.query.kind) ? req.query.kind : 'all';
  const star = [1, 2, 3, 4, 5].includes(Number(req.query.star)) ? Number(req.query.star) : null;
  const page = Math.max(1, Math.min(Number(req.query.page) || 1, 500));
  const where = []; const args = [];
  if (kind !== 'all') { where.push('r.kind = ?'); args.push(kind); }
  if (star) { where.push('r.rating = ?'); args.push(star); }
  const per = 24;
  const rows = await reviews.list({ where: where.join(' AND ') || '1=1', args, limit: per + 1, offset: (page - 1) * per });
  res.render('reviews', { nav: 'reviews', kinds: REVIEW_KINDS, kind, star, page, rows: rows.slice(0, per), more: rows.length > per, stats: await reviews.shopStats() });
});

router.get('/how-to-buy', (req, res) => res.render('how', { nav: 'help' }));

module.exports = router;
