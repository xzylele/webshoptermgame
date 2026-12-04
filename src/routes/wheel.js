'use strict';
// Lucky wheel page (/wheel) and spinning (/wheel/spin). The page's script spins with fetch and gets JSON
// back so it can animate; without JavaScript the form posts normally and the result shows as a flash message.
const shop = require('../lib/shop');
const wheel = require('../lib/wheel');
const { asyncRouter, requireUser, isStaff } = require('../lib/web');

const router = asyncRouter();

// Wheel drawing: each prize gets an equal slice (the chances are hidden in the weights).
function slices(list) {
  const n = list.length;
  const seg = 360 / n;
  const pt = (deg, r) => {
    const a = (deg * Math.PI) / 180;
    return `${(r * Math.sin(a)).toFixed(2)} ${(-r * Math.cos(a)).toFixed(2)}`;
  };
  return list.map((p, i) => {
    const mid = i * seg;
    const from = mid - seg / 2;
    const to = mid + seg / 2;
    const path = n === 1 ? 'M0 -96 A96 96 0 1 1 -0.01 -96 Z' : `M0 0 L${pt(from, 96)} A96 96 0 ${seg > 180 ? 1 : 0} 1 ${pt(to, 96)} Z`;
    const tone = n % 2 && i === n - 1 ? 'c' : i % 2 ? 'b' : 'a';
    return { ...p, mid, path, tone };
  });
}

router.get('/wheel', async (req, res) => {
  const list = await wheel.prizes();
  const st = req.user ? await wheel.status(req.user.id) : { ...wheel.config(), canSpin: false };
  if (!st.enabled && !isStaff(req.user)) {
    return res.status(404).render('error', { title: 'กงล้อนำโชค', message: 'กงล้อนำโชคยังไม่เปิดให้หมุนตอนนี้ ติดตามประกาศจากร้านนะ' });
  }
  if (!req.user) req.session.returnTo = '/wheel'; // back here after signing in
  res.render('wheel', {
    nav: 'wheel', st, segs: slices(list), describe: wheel.describe,
    mine: req.user ? await wheel.history(req.user.id) : [], winners: await wheel.recentWinners(), couponDays: wheel.COUPON_DAYS,
  });
});

router.post('/wheel/spin', requireUser, async (req, res) => {
  const json = (req.get('accept') || '').includes('application/json');
  let r;
  try {
    r = await wheel.spin(req.user.id);
  } catch (e) {
    if (json && e instanceof shop.ShopError) return res.status(400).json({ error: e.message });
    throw e;
  }
  if (json) {
    const st = await wheel.status(req.user.id);
    return res.json({ index: r.index, kind: r.prize.kind, label: r.prize.label, message: r.message, coupon: r.coupon, free: r.free, points: st.points, left: st.left, freeLeft: st.freeLeft, canSpin: st.canSpin, cost: st.cost });
  }
  req.flash(r.prize.kind === 'none' ? 'info' : 'ok', r.message);
  res.redirect('/wheel');
});

module.exports = router;
