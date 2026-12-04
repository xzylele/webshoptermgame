'use strict';
// Where uploaded pictures live.
//   Supabase Storage (when SUPABASE_URL + SUPABASE_SECRET_KEY are set):
//     bucket "slips"    private — payment slips, served only through /admin/slips/:file (admin check)
//     bucket "listings" public  — game ID photos, /uploads/listings/:file redirects to the Supabase CDN
//     bucket "banners"  public  — home page banners, /uploads/banners/:file
//     bucket "tickets"  private — pictures attached to problem reports, /support/files/:file (owner or admin)
//     object key = "<DB_SCHEMA>/<file>" so the real shop, demo and tests never mix files.
//   Otherwise: local disk in DATA_DIR/uploads/<folder> (handy offline / without keys).
// Callers only ever deal with the bare file name ("<24 hex>.jpg"), which is what the DB stores.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { DATA_DIR, SCHEMA } = require('../db');

const BASE = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY || '';
const remote = Boolean(BASE && KEY);
const BUCKETS = { slips: { public: false }, listings: { public: true }, banners: { public: true }, tickets: { public: false } };
const FILE_RE = /^[a-f0-9]{24}\.(jpg|png|webp)$/;
const MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

class StorageError extends Error {}

const localDir = (folder) => path.join(DATA_DIR, 'uploads', folder);
const objectPath = (file) => `${encodeURIComponent(SCHEMA)}/${file}`;

async function api(method, url, { body, headers = {}, ok = [200] } = {}) {
  const res = await fetch(`${BASE}/storage/v1${url}`, {
    method,
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, ...headers },
    body,
    signal: AbortSignal.timeout(30000),
  });
  if (!ok.includes(res.status)) {
    const text = await res.text().catch(() => '');
    throw new StorageError(`Supabase Storage ${method} ${url} -> ${res.status} ${text.slice(0, 200)}`);
  }
  return res;
}
const json = (obj) => ({ body: JSON.stringify(obj), headers: { 'Content-Type': 'application/json' } });

// Creates the two buckets once (safe to call on every start).
async function init() {
  if (!remote) {
    for (const f of Object.keys(BUCKETS)) fs.mkdirSync(localDir(f), { recursive: true });
    return;
  }
  const existing = new Set((await (await api('GET', '/bucket')).json()).map((b) => b.id));
  for (const [id, opt] of Object.entries(BUCKETS)) {
    if (existing.has(id)) continue;
    await api('POST', '/bucket', {
      ...json({ id, name: id, public: opt.public, file_size_limit: 5 * 1024 * 1024, allowed_mime_types: Object.values(MIME) }),
      ok: [200, 409], // 409 = another process created it first
    });
  }
}

// Saves an uploaded picture and returns its new file name.
async function save(folder, buffer, ext) {
  const file = crypto.randomBytes(12).toString('hex') + ext;
  if (!remote) {
    await fs.promises.writeFile(path.join(localDir(folder), file), buffer);
    return file;
  }
  await api('POST', `/object/${folder}/${objectPath(file)}`, {
    body: buffer,
    headers: { 'Content-Type': MIME[ext], 'Cache-Control': 'max-age=604800' },
  });
  return file;
}

// Deletes pictures; never throws (a leftover file is harmless, a failed checkout is not).
async function remove(folder, files) {
  files = [].concat(files).filter((f) => FILE_RE.test(String(f)));
  if (!files.length) return;
  try {
    if (!remote) {
      await Promise.all(files.map((f) => fs.promises.unlink(path.join(localDir(folder), f)).catch(() => {})));
      return;
    }
    await api('DELETE', `/object/${folder}`, json({ prefixes: files.map((f) => `${SCHEMA}/${f}`) }));
  } catch (err) {
    console.error('ลบรูปไม่สำเร็จ:', err.message);
  }
}

// Sends a picture to the browser. Private pictures are streamed through this server,
// public ones redirect to Supabase's CDN so the image doesn't travel through us.
async function send(folder, file, res) {
  if (!FILE_RE.test(file)) return res.sendStatus(404);
  if (!remote) {
    return res.sendFile(path.join(localDir(folder), file), { maxAge: '7d' }, (err) => err && !res.headersSent && res.sendStatus(404));
  }
  if (BUCKETS[folder].public) {
    res.set('Cache-Control', 'public, max-age=604800');
    return res.redirect(302, `${BASE}/storage/v1/object/public/${folder}/${objectPath(file)}`);
  }
  const r = await api('GET', `/object/${folder}/${objectPath(file)}`, { ok: [200, 400, 404] });
  if (r.status !== 200) return res.sendStatus(404);
  res.set('Content-Type', MIME[path.extname(file)]);
  res.set('Cache-Control', 'private, max-age=3600');
  res.send(Buffer.from(await r.arrayBuffer()));
}

// True if the picture is still stored (checks storage itself, not the CDN cache).
async function exists(folder, file) {
  if (!FILE_RE.test(file)) return false;
  if (!remote) return fs.existsSync(path.join(localDir(folder), file));
  return (await api('HEAD', `/object/${folder}/${objectPath(file)}`, { ok: [200, 400, 404] })).status === 200;
}

// Test helper: deletes every picture this schema stored.
async function removeAll() {
  if (!remote) return;
  for (const folder of Object.keys(BUCKETS)) {
    for (;;) {
      const list = await (await api('POST', `/object/list/${folder}`, json({ prefix: `${SCHEMA}/`, limit: 1000 }))).json();
      const files = list.map((o) => o.name).filter((n) => FILE_RE.test(n));
      if (!files.length) break;
      await api('DELETE', `/object/${folder}`, json({ prefixes: files.map((f) => `${SCHEMA}/${f}`) }));
    }
  }
}

module.exports = { init, save, remove, send, exists, removeAll, remote, origin: remote ? new URL(BASE).origin : null, FILE_RE, StorageError };
