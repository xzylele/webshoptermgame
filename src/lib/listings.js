'use strict';
// Game ID (listing) filters. The owner types highlights as "key: value" lines (e.g. "สกิน: 156 ชุด");
// we read rank / skins / heroes out of them so customers can filter without extra form fields.
const { q } = require('../db');

const RANK_KEY = /แรงก์|แรงค์|rank|ระดับ/i;
const SKIN_KEY = /สกิน|skin/i;
const HERO_KEY = /ฮีโร่|ตัวละคร|เอเจนต์|ตัว|hero|character|agent|champion|แชมป์/i;

const firstNumber = (v) => {
  const m = /\d[\d,]*/.exec(String(v));
  if (!m) return null;
  const n = Number(m[0].replace(/,/g, ''));
  return Number.isSafeInteger(n) && n < 1e6 ? n : null;
};

// specs: [[key, value], ...] → { rank, skins, heroes }
function facets(specs) {
  const out = { rank: '', skins: null, heroes: null };
  for (const [k, v] of specs || []) {
    const key = String(k);
    if (!out.rank && RANK_KEY.test(key)) out.rank = String(v).trim().slice(0, 40);
    else if (out.skins == null && SKIN_KEY.test(key)) out.skins = firstNumber(v);
    else if (out.heroes == null && HERO_KEY.test(key)) out.heroes = firstNumber(v);
  }
  return out;
}

async function saveFacets(id, specs) {
  const f = facets(specs);
  await q.run('UPDATE listings SET rank_name = ?, skins = ?, heroes = ? WHERE id = ?', f.rank, f.skins, f.heroes, id);
}

// Listings saved before the filter existed.
async function backfill() {
  const rows = await q.all("SELECT id, specs FROM listings WHERE rank_name = '' AND skins IS NULL AND heroes IS NULL AND specs <> '[]'");
  for (const r of rows) {
    let specs = [];
    try { specs = JSON.parse(r.specs); } catch { /* bad JSON: leave empty */ }
    const f = facets(specs);
    if (f.rank || f.skins != null || f.heroes != null) await saveFacets(r.id, specs);
  }
}

const SORTS = {
  new: { label: 'ลงขายล่าสุด', sql: 'l.id DESC' },
  cheap: { label: 'ราคาต่ำ → สูง', sql: 'l.price, l.id DESC' },
  pricey: { label: 'ราคาสูง → ต่ำ', sql: 'l.price DESC, l.id DESC' },
  skins: { label: 'สกินเยอะสุด', sql: 'l.skins DESC NULLS LAST, l.id DESC' },
  heroes: { label: 'ฮีโร่/ตัวละครเยอะสุด', sql: 'l.heroes DESC NULLS LAST, l.id DESC' },
};
const PRICES = [[0, 500], [500, 1000], [1000, 2000], [2000, 5000], [5000, 0]]; // baht, 0 = no upper limit

const int = (v, max) => {
  const n = Number(String(v ?? '').replace(/[,\s]/g, ''));
  return Number.isInteger(n) && n > 0 && n <= max ? n : null;
};

// Query string → clean filter. games = active games (for the slug).
function parseFilter(query, games) {
  const game = games.find((g) => g.slug === query.g) || null;
  const price = PRICES.find(([a, b]) => `${a}-${b}` === query.price) || null;
  return {
    game,
    rank: String(query.rank || '').trim().slice(0, 40),
    price,
    skins: int(query.skins, 100000),
    heroes: int(query.heroes, 100000),
    sort: SORTS[query.sort] ? query.sort : 'new',
    word: String(query.w || '').trim().slice(0, 60),
  };
}

const isFiltered = (f) => !!(f.game || f.rank || f.price || f.skins || f.heroes || f.word || f.sort !== 'new');

async function search(f, limit = 60) {
  const where = ["l.status = 'active'"];
  const args = [];
  if (f.game) { where.push('l.game_id = ?'); args.push(f.game.id); }
  if (f.rank) { where.push('l.rank_name = ?'); args.push(f.rank); }
  if (f.price) {
    where.push('l.price >= ?'); args.push(f.price[0] * 100);
    if (f.price[1]) { where.push('l.price < ?'); args.push(f.price[1] * 100); }
  }
  if (f.skins) { where.push('l.skins >= ?'); args.push(f.skins); }
  if (f.heroes) { where.push('l.heroes >= ?'); args.push(f.heroes); }
  if (f.word) {
    where.push("(l.title ILIKE ? OR l.subtitle ILIKE ? OR l.tags ILIKE ? OR l.specs ILIKE ?)");
    const like = `%${f.word.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    args.push(like, like, like, like);
  }
  const rows = await q.all(`SELECT l.*, g.name AS game_name, g.short FROM listings l JOIN games g ON g.id = l.game_id
    WHERE ${where.join(' AND ')} ORDER BY ${SORTS[f.sort].sql} LIMIT ?`, ...args, limit);
  return rows.map((l) => ({ ...l, images: JSON.parse(l.images) }));
}

// What the filter dropdowns can offer: games that have IDs for sale, and ranks (of the chosen game).
async function options(gameId) {
  const [games, ranks, total] = await Promise.all([
    q.all("SELECT g.slug, g.name, COUNT(*) AS n FROM listings l JOIN games g ON g.id = l.game_id WHERE l.status = 'active' GROUP BY g.id, g.slug, g.name, g.sort ORDER BY g.sort, g.name"),
    q.all(`SELECT rank_name, COUNT(*) AS n FROM listings WHERE status = 'active' AND rank_name <> '' ${gameId ? 'AND game_id = ?' : ''}
      GROUP BY rank_name ORDER BY rank_name`, ...(gameId ? [gameId] : [])),
    q.get("SELECT COUNT(*) AS n FROM listings WHERE status = 'active'"),
  ]);
  return { games, ranks, total: total.n };
}

module.exports = { facets, saveFacets, backfill, SORTS, PRICES, parseFilter, isFiltered, search, options };
