'use strict';
// Shared route helpers: auth guards, uploads, async wrapper.
const express = require('express');
const multer = require('multer');
const storage = require('./storage');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// express.Router whose handlers may be async: a rejected promise goes to the error handler.
function asyncRouter() {
  const router = express.Router();
  for (const m of ['get', 'post', 'use', 'all']) {
    const orig = router[m].bind(router);
    router[m] = (...args) => orig(...args.map((a) => (typeof a === 'function' && a.length < 4 ? wrap(a) : a)));
  }
  return router;
}

function requireUser(req, res, next) {
  if (req.user) return next();
  if (req.method === 'GET') req.session.returnTo = req.originalUrl;
  req.flash('info', 'เข้าสู่ระบบก่อนนะ');
  res.redirect('/login');
}

// Roles: 'admin' = shop owner (everything), 'staff' = employee (daily work only), 'user' = customer.
const ROLES = { admin: 'เจ้าของร้าน', staff: 'พนักงาน' };
const isStaff = (u) => !!u && (u.role === 'admin' || u.role === 'staff');
const isOwner = (u) => !!u && u.role === 'admin';

// Back office: owner and staff.
function requireAdmin(req, res, next) {
  if (isStaff(req.user)) return next();
  if (!req.user) return requireUser(req, res, next);
  res.status(403).render('error', { title: 'ไม่มีสิทธิ์', message: 'หน้านี้สำหรับแอดมินเท่านั้น' });
}

// Money, prices, settings and the team: owner only.
function requireOwner(req, res, next) {
  if (isOwner(req.user)) return next();
  if (!isStaff(req.user)) return requireAdmin(req, res, next);
  if (req.method !== 'GET') {
    req.flash('error', 'พนักงานทำรายการนี้ไม่ได้ ให้เจ้าของร้านทำ');
    return res.redirect(req.get('referer') || '/admin');
  }
  res.status(403).render('error', { title: 'เฉพาะเจ้าของร้าน', message: 'หน้านี้เปิดได้เฉพาะเจ้าของร้าน บัญชีพนักงานเข้าไม่ได้' });
}

const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

// Multer keeps the picture in memory; the route saves it with saveImage() only after
// CSRF and ownership checks pass, so rejected requests never leave files behind.
function imageUpload() {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 8 },
    fileFilter: (req, file, cb) => {
      if (IMAGE_TYPES[file.mimetype]) return cb(null, true);
      const err = new Error('bad type');
      err.userMessage = 'รองรับเฉพาะรูป JPG, PNG หรือ WebP';
      cb(err);
    },
  });
}

// Real file type from the first bytes (the browser's claimed type can be anything).
function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

// Saves one multer file to storage and returns the stored file name.
async function saveImage(folder, file) {
  const { ShopError } = require('./shop');
  const ext = sniffImage(file.buffer);
  if (!ext) throw new ShopError('ไฟล์นี้ไม่ใช่รูป JPG, PNG หรือ WebP');
  try {
    return await storage.save(folder, file.buffer, ext);
  } catch (err) {
    console.error('อัปโหลดรูปไม่สำเร็จ:', err.message);
    throw new ShopError('อัปโหลดรูปไม่สำเร็จ ลองใหม่อีกครั้ง');
  }
}

function parseBaht(v) {
  const n = Number(String(v || '').replace(/[,฿\s]/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN;
}

module.exports = { wrap, asyncRouter, requireUser, requireAdmin, requireOwner, isStaff, isOwner, ROLES, imageUpload, saveImage, sniffImage, parseBaht };
