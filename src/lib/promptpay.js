'use strict';
// Builds a Thai QR (PromptPay) payload with a fixed amount, per the EMVCo merchant-presented spec.
const QRCode = require('qrcode');

function tlv(id, value) {
  return id + String(value.length).padStart(2, '0') + value;
}

function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// target: mobile number (0812345678), national/tax id (13 digits) or e-wallet id (15 digits)
function normalizeTarget(target) {
  const digits = String(target || '').replace(/\D/g, '');
  if (digits.length === 10 && digits.startsWith('0')) return { tag: '01', value: ('0000000000000' + '66' + digits.slice(1)).slice(-13) };
  if (digits.length === 13) return { tag: '02', value: digits };
  if (digits.length === 15) return { tag: '03', value: digits };
  return null;
}

function payload(target, amountSatang) {
  const t = normalizeTarget(target);
  if (!t) throw new Error('PromptPay ID ไม่ถูกต้อง');
  const merchant = tlv('00', 'A000000677010111') + tlv(t.tag, t.value);
  let p =
    tlv('00', '01') +
    tlv('01', amountSatang ? '12' : '11') +
    tlv('29', merchant) +
    tlv('53', '764') +
    (amountSatang ? tlv('54', (amountSatang / 100).toFixed(2)) : '') +
    tlv('58', 'TH');
  p += '6304';
  return p + crc16(p);
}

async function qrDataUrl(target, amountSatang) {
  return QRCode.toDataURL(payload(target, amountSatang), { margin: 1, width: 320, errorCorrectionLevel: 'M' });
}

module.exports = { payload, qrDataUrl, normalizeTarget, crc16 };
