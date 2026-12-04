# AGENTS.md — คู่มือสำหรับ AI / นักพัฒนาที่จะทำโปรเจกต์นี้ต่อ

อ่านไฟล์นี้ให้จบก่อนแก้โค้ด มันสรุปทุกอย่างที่ต้องรู้: ร้านทำอะไร โค้ดอยู่ตรงไหน กติกาที่ต้องทำตาม และงานที่ค้างอยู่

## 1. โปรเจกต์นี้คืออะไร

**GameTopup** — เว็บร้านค้าออนไลน์ภาษาไทย ขาย 4 อย่าง:

| หมวด | ตัวอย่าง | ลูกค้าได้ของยังไง |
|---|---|---|
| เติมเกม (`topup`) | ROV, Free Fire, Genshin | ลูกค้ากรอก UID → แอดมินเติมเองแล้วกด "ส่งแล้ว" |
| ไอดีเกม (`listing`) | ไอดี ROV สกินเยอะ | ได้ข้อมูลล็อกอินทันทีหลังจ่าย (ไอดีถูกจองระหว่างรอจ่าย) |
| ไอเทมเกม (`item`) | Blox Fruits | แอดมินส่งให้ในเกมเอง |
| โค้ดสตรีมมิ่ง / บัตรเติมเงิน (`stream`, `card`) | Netflix, Spotify, Steam | ได้โค้ดจากคลังทันที ถ้าคลังหมด ออเดอร์รอ แล้วส่งอัตโนมัติเมื่อแอดมินเติมโค้ด |

โปรโมชันและสมาชิก: **Flash Sale** (ลดราคาตามช่วงเวลา จำกัดจำนวน/ต่อคน) · **ระดับสมาชิก** (ยอดซื้อสะสม → ส่วนลด %) ·
**แต้มสะสม** (ได้เมื่อจ่าย ใช้ลดราคาที่ตะกร้า) · **แบนเนอร์หน้าแรก + ป้ายประกาศ** · **โค้ดเงินสด** (กรอกที่กระเป๋าเงิน → เข้ายอดเงิน)

จ่ายเงินได้ 2 แบบ: **ยอดเงินในเว็บ (wallet)** ตัดทันที / **PromptPay QR** ลูกค้าแนบสลิป → แอดมินกดยืนยัน
ยังไม่มี payment gateway และยังไม่มี API เติมเกมอัตโนมัติ (ตั้งใจ ต้องให้เจ้าของสมัครผู้ให้บริการก่อน)

ธีม: ขาว/ส้ม (โหมดสว่าง) และ ดำ/ส้ม (โหมดมืด) · ข้อความบนเว็บเป็นภาษาไทยทั้งหมด

### คุยกับเจ้าของร้านยังไง
- **ตอบเป็นภาษาไทย ใช้คำง่าย ๆ** เจ้าของไม่ใช่โปรแกรมเมอร์ อธิบายเป็นผลที่เห็นบนเว็บ ไม่ใช่ชื่อไฟล์/ฟังก์ชัน
- **ห้ามขอหรือรับ key/รหัสผ่านผ่านแชต** ให้เจ้าของใส่ในไฟล์ `.env` เอง ถ้าเขาเผลอส่งมา ให้แนะนำให้เปลี่ยนใหม่
- ห้ามพิมพ์รหัสผ่านทดสอบหรือ key ลงในแชต (อยู่ในไฟล์ `data*/ADMIN_LOGIN.txt` และ `.env`)

## 2. เทคโนโลยี

- Node.js 22+ (CommonJS, ไม่มี build step), Express 4, EJS 7 (render ฝั่งเซิร์ฟเวอร์), CSS/JS ธรรมดา
- ฐานข้อมูล: **PostgreSQL บน Supabase** ผ่าน `pg` (ย้ายมาจาก SQLite แล้ว — ไม่มี SQLite ในโค้ดอีก)
- อื่น ๆ: express-session (เก็บ session ใน DB), bcryptjs, multer (อัปโหลดรูป), qrcode, helmet (CSP)

## 3. รันยังไง

```powershell
npm install
npm start          # http://localhost:3000  ใช้ schema "shop" (ร้านจริง)
npm run dev        # รีสตาร์ทเองเมื่อแก้โค้ด
npm test           # ~1 นาที สร้าง schema ชั่วคราวใน Supabase แล้วลบทิ้ง
npm run seed -- --demo   # ใส่ข้อมูลทดลอง
```

- ทุกคำสั่งอ่าน `.env` เอง (`process.loadEnvFile` ใน `src/db.js`) ค่าที่ตั้งใน environment อยู่แล้วจะไม่ถูกทับ
- **ร้านทดลอง (demo)**: `.claude/launch.json` → config `webshop-demo` รันพอร์ต 3100 ด้วย `DEMO=1 DATA_DIR=data-demo DB_SCHEMA=shop_demo`
  ใส่สินค้า ไอดีตัวอย่าง โค้ด TEST-… คูปอง WELCOME5 และลูกค้าทดสอบ (ยอด ฿1,000) ให้อัตโนมัติ
  + โปรตัวอย่างครั้งเดียว (`seedDemoPromo`): Flash Sale 2 รายการ 3 วัน, แบนเนอร์ 2 อัน, ป้ายประกาศ, โค้ดเงินสด DEMO-GIFT-50, แต้มทดลอง 150
  อีเมล/รหัสผ่านทดสอบอยู่ใน `data-demo/ADMIN_LOGIN.txt`
- ครั้งแรกที่รัน ระบบสร้างตาราง + สินค้าตั้งต้น + บัญชีแอดมิน (รหัสเขียนไว้ใน `<DATA_DIR>/ADMIN_LOGIN.txt`)

### ตัวแปรใน `.env` (ดูคำอธิบายเต็มใน `.env.example`)
| ตัวแปร | ใช้ทำอะไร |
|---|---|
| `DATABASE_URL` | **จำเป็น** Supabase *Session pooler* (พอร์ต 5432) — ที่อยู่ `db.xxx.supabase.co` เป็น IPv6 อย่างเดียว เครื่องเจ้าของต่อไม่ได้ · ห้ามใช้ Transaction pooler (6543) |
| `DB_SCHEMA` | schema ที่เก็บตาราง ค่าเริ่ม `shop` (ไม่ใช้ `public` เพื่อไม่ให้ Supabase REST API อ่านข้อมูลได้) |
| `SECRET_KEY` | คีย์เข้ารหัส AES-GCM ของโค้ด/รหัสไอดีใน DB **ห้ามเปลี่ยน/ทำหาย** ไม่งั้นถอดของเก่าไม่ได้ |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | ใช้กับ **Supabase Storage** (เก็บรูป) — ถ้าไม่ตั้ง รูปจะเก็บบนดิสก์ใน `DATA_DIR/uploads` แทน |
| `SUPABASE_PUBLISHABLE_KEY` | เก็บไว้แต่ยังไม่ได้ใช้ (เผื่อ Supabase Auth) |
| `DATA_DIR` | โฟลเดอร์ไฟล์รหัสแอดมิน (และรูป ถ้าไม่ได้ตั้ง Supabase) ค่าเริ่ม `./data` |
| `COOKIE_SECURE`, `TRUST_PROXY` | ตั้งเป็น 1 ตอนขึ้น HTTPS / อยู่หลัง proxy |
| `ORDER_TTL_MIN` | นาทีที่รอจ่าย PromptPay ก่อนยกเลิก (30) |

## 4. แผนที่โค้ด

```
src/
  server.js        Express app: helmet, static (/static?v=mtime), session store (DbStore), locals ต่อ request,
                   CSRF, error handler, งานทุก 1 นาที (ยกเลิกออเดอร์หมดเวลา + ลบ session เก่า)
  db.js            ต่อ Postgres, SCHEMA_SQL (ตารางทั้งหมด), q.get/all/run/insert, tx(), settings cache, init()
  seed.js          สินค้าตั้งต้น 8 เกม + 12 สินค้า, แอดมินคนแรก, ข้อมูล demo
  lib/
    shop.js        ★ ตรรกะหลัก: resolveRef, ตะกร้า, คูปอง, createOrder, markPaid, fulfill (ส่งโค้ด/ไอดี),
                   setItemStatus, refundItem, cancelOrder, expireOrders, orderViews, เติมเงิน wallet
    reviews.js     รีวิว (เฉพาะคนซื้อ + ของส่งแล้ว, 1 รายการ 1 รีวิว), สถิติดาว, ปิดชื่อเป็น ส***ย
    reports.js     รายงานยอดขาย (นับตามวันที่จ่าย เวลาไทย), กำไรจากต้นทุน, CSV
    flash.js       Flash Sale: running() (cache 5 วิ), saleMap/apply (ใส่ราคาลดให้ resolveRef), claim (กันขายเกิน), release (คืนจำนวนเมื่อยกเลิก)
    members.js     ระดับสมาชิก tiers()/tierOf(spent), ตั้งค่าแต้ม pointsConfig(), earnFor(total), addPoints() (ต้องอยู่ใน tx)
    saved.js       จำ UID เกม: remember() (เรียกใน createOrder, เก็บ 8 อัน/เกม, scope `game:<id>` หรือ `product:<id>`), forUser, listWithNames
    tickets.js     แจ้งปัญหา: create/reply/setStatus/messages (ข้อความเข้ารหัส), เปิดค้างได้ 5 เรื่อง, 1 ออเดอร์มีเรื่องเปิดได้ 1 เรื่อง
    wheel.js       กงล้อนำโชค: config() (settings wheel_*), prizes(), status() (สิทธิ์หมุนวันนี้), spin() (สุ่มด้วย crypto.randomInt ตามน้ำหนัก, ใน tx), คูปองรางวัล = coupons.user_id (ใช้ได้เฉพาะเจ้าของ 7 วัน)
    gifts.js       โค้ดเงินสด: create (สุ่ม GT-XXXX-XXXX-XXXX หรือตั้งเอง), redeem → wallet, จำกัดกรอกผิด 8 ครั้ง/10 นาที (ในหน่วยความจำ)
    listings.js    ตัวกรองไอดีเกม: facets(specs) อ่าน แรงก์/สกิน/ฮีโร่ จาก "ข้อมูลเด่น" (หัวข้อ: ค่า) → listings.rank_name/skins/heroes (บันทึกตอนแอดมินกดบันทึก + backfill ตอนเปิดเซิร์ฟเวอร์),
                   parseFilter(query) (?cat=id&g=&rank=&price=a-b&skins=&heroes=&w=&sort=), search(), options() (เกม/แรงก์ที่มีขาย)
    recommend.js   แนะนำสินค้า: topSellers() ขายดี 7 วัน (เติมจาก 30 วัน, cache 10 นาที), alsoBought(items, {userId}) ลูกค้าคนอื่นที่ซื้อของเดียวกันซื้ออะไรด้วย (180 วัน)
                   แนะนำเฉพาะแพ็กเกจเติมเกม/สินค้า (ไม่แนะนำไอดีเพราะมีชิ้นเดียว) แสดงที่หน้าแรก ("ขายดีตอนนี้"), ตะกร้า, คำสั่งซื้อ ผ่าน views/partials/suggest.ejs
    notify.js      กระดิ่งแจ้งเตือนลูกค้า: add(userId, kind, text, link) (ใช้ใน tx ได้, ห้ามใส่โค้ด/รหัสในข้อความ), list, markAllRead, cleanup (เก็บ 90 วัน / 200 อันต่อคน)
                   ส่งจาก shop.js (ยืนยันจ่าย, ส่งของทีหลัง, setItemStatus delivered/failed, คืนเงิน, หมดเวลา, เติมเงิน), tickets.reply (ร้านตอบ), admin (ยกเลิก/ปรับยอด/แต้ม)
                   ซื้อด้วย wallet แล้วได้ของทันที (`markPaidInTx(id, { instant: true })`) ไม่แจ้ง เพราะลูกค้าเห็นบนจออยู่แล้ว
    audit.js       log(req, action, ref, detail) บันทึกว่าแอดมิน/พนักงานคนไหนทำอะไร (ref = 'order:12' | 'user:7' | 'topup:3'), recent(), ACTIONS
    crypto.js      encrypt/decrypt (AES-256-GCM) + sessionSecret
    promptpay.js   สร้าง payload PromptPay (EMVCo + CRC16) และ QR
    web.js         asyncRouter, requireUser/requireAdmin, imageUpload (multer ในหน่วยความจำ) + saveImage (ตรวจชนิดไฟล์จริง), parseBaht
    storage.js     ที่เก็บรูป: Supabase Storage (bucket slips=private, listings=public, key = <DB_SCHEMA>/<ไฟล์>) หรือดิสก์ถ้าไม่มี key
    icons.js       ไอคอน SVG inline → icon('cart', 20)
  routes/
    store.js       หน้าแรก, /listing/:id, /search, /buy, ตะกร้า, /checkout, /reviews, /how-to-buy
    account.js     login/register/logout, /notifications (กระดิ่ง เปิดแล้วอ่านทั้งหมด), /account, /orders (+รีวิว, จ่ายเงิน, แนบสลิป), /wallet
    support.js     ลูกค้า: /support (รายการ), /support/new (?order=), /support/:id (คุย + แนบรูป), /support/files/:file (เจ้าของ/แอดมินเท่านั้น)
    wheel.js       /wheel (หน้ากงล้อ วาด SVG ฝั่งเซิร์ฟเวอร์) + POST /wheel/spin (ตอบ JSON ถ้า Accept: application/json ให้ app.js หมุน, ไม่งั้น flash+redirect)
    admin-support.js /admin/tickets (?f=open|answered|closed|all), /admin/tickets/:id (ตอบ/ปิด/เปิดใหม่)
    admin-promo.js /admin/flash, /admin/banners (+ /admin/announce), /admin/gifts (+CSV), /admin/members, /admin/users/:id/points, /admin/wheel (ตั้งค่า + รางวัล)
    admin-team.js  /admin/users/:id (หน้ารายละเอียดลูกค้า: ออเดอร์ กระเป๋า แต้ม เติมเงิน ปัญหา UID กงล้อ + ปรับยอด), /admin/staff (ทีมงาน + log ใครทำอะไร, เจ้าของเท่านั้น)
    admin.js       /admin/* : ภาพรวม, ออเดอร์, เติมเงิน, คลังโค้ด, ไอดี, เกม/สินค้า, คูปอง, ลูกค้า,
                   รายงาน (+CSV), รีวิว, ตั้งค่าร้าน
views/             EJS: partials/ (head, navbar, footer, flash, review-card), admin/ (_top, _bottom + หน้าต่าง ๆ)
public/css/app.css ดีไซน์ทั้งหมด (CSS variables ใน :root และ :root[data-theme=dark])
public/js/         theme.js (โหลดใน <head>), app.js (แสดง/คัดลอกโค้ด, gallery, นับถอยหลัง, data-confirm, data-autosubmit)
test/shop.test.js  18 เทสต์: logic ร้าน, ตัวกรองไอดี/แนะนำสินค้า, กระดิ่งแจ้งเตือน, ทีมงาน/พนักงาน, Flash Sale, แต้ม/ระดับ, โค้ดเงินสด, จำ UID, แจ้งปัญหา, กงล้อ, โค้ดหมดอายุ/คืนเงินของที่ส่งแล้ว + ฟอร์มหลังบ้านกรอกผิด + HTTP smoke test ทุกหน้า
```

## 5. ข้อมูลและสถานะ (ตารางหลักใน `src/db.js`)

- `users` (role `user` | `admin` = เจ้าของร้าน | `staff` = พนักงาน, `balance` = ยอด wallet), `sessions`, `settings` (key/value)
- แคตตาล็อก: `games` → `packages` (เติมเกม) · `products` (kind item|stream|card, delivery code|manual) · `codes` (คลังโค้ด เข้ารหัส) · `listings` (ไอดีเกม status draft|active|reserved|sold|hidden, `cred_enc` เข้ารหัส)
- การซื้อ: `cart_items` → `orders` → `order_items` (snapshot ชื่อ/ราคา/ต้นทุนตอนซื้อ)
- เงิน: `wallet_tx` (ทุกการเปลี่ยนยอด), `topups` (เติมเงินเข้ากระเป๋าด้วย PromptPay), `coupons`
- `reviews` (unique ต่อ order_item)
- โปร: `flash_sales` (ref_type/ref_id, sale_price, starts_at/ends_at, qty_limit, per_user, sold) · `banners` · `gift_codes` (code_hash = HMAC, code_enc) + `gift_redemptions` (unique code+user)
- กงล้อ: `wheel_prizes` (kind points|wallet|coupon|none, value = แต้ม/สตางค์/%, cap, weight, stock, won) · `wheel_spins` (ประวัติ + นับสิทธิ์รายวันตามวันไทย) · `coupons.user_id` = คูปองส่วนตัว (หน้าคูปองแอดมินซ่อนไว้)
- `notifications` (user_id, kind, text, link, read_at) — จำนวนที่ยังไม่อ่านอยู่ใน `user.notif_unread` ทุกหน้า
- `saved_targets` (UID ที่ลูกค้าเคยใช้ unique user+scope+target+server, nickname) · `tickets` (status open|answered|closed, user_unread) + `ticket_messages` (author user|admin, body_enc, image = ไฟล์ใน bucket private `tickets`)
- สมาชิก: `users.points`, `users.spent` (ยอดจ่ายสะสม หักคืนเงิน → ใช้หาระดับ) · `points_tx` (ประวัติแต้ม)
- ส่วนลดในออเดอร์: `discount` = รวมทุกส่วนลด, แยกเป็น `coupon_discount`, `tier_discount` (+`tier_name`), `points_discount` (+`points_used`), และ `points_earned`
  `order_items.flash_sale_id` / `list_price` = ซื้อตอน Flash Sale และราคาปกติตอนนั้น
- รูป: `orders.slip_path` / `topups.slip_path` เก็บแค่ชื่อไฟล์ (`<24 hex>.jpg`) · `listings.images` เป็น JSON ของ `/uploads/listings/<ไฟล์>`
- คอลัมน์ `cost` ใน packages/products/listings และ `unit_cost` ใน order_items = ต้นทุน (NULL = ไม่ได้ใส่)

**สถานะออเดอร์** `pending_payment` → (แนบสลิป) `verifying` → (แอดมินยืนยัน / จ่าย wallet) `paid` → (ทุกรายการส่งแล้ว) `completed`
ทางอื่น: `cancelled` (ยกเลิก/หมดเวลา 30 นาที) · `refunded` (ทุกรายการถูกคืนเงิน)
**สถานะรายการ** `pending` | `processing` | `delivered` | `failed` | `cancelled` (= คืนเงินแล้ว)
`refreshOrderStatus()` คำนวณสถานะออเดอร์จากสถานะรายการ — อย่าเซ็ตสถานะออเดอร์เองตรง ๆ

**การคิดราคา** (`shop.quote()` ใช้ทั้งหน้าตะกร้าและตอนสร้างออเดอร์ ให้ตรงกันเสมอ)
ราคาสินค้า (Flash Sale แทนราคาปกติถ้ามี) → ส่วนลดระดับสมาชิก % (เฉพาะสินค้าที่ไม่ใช่ Flash Sale) → คูปอง → แต้ม (ไม่เกิน `points_max_percent`% ของยอดที่เหลือ)
- ตะกร้าส่ง `expect` (ยอดที่ลูกค้าเห็น) ถ้าตอนกดจ่ายยอดไม่ตรง (เช่น Flash Sale เพิ่งจบ) จะไม่ให้จ่ายและบอกให้ตรวจตะกร้า
- จ่ายแล้ว (`markPaidInTx`): `spent += total`, ให้แต้ม `points_earned` · ยกเลิกก่อนจ่าย: คืนแต้มที่ใช้ + คืนจำนวน Flash Sale
- โค้ดในคลัง: ขายได้เมื่อ `status='available'` และยังไม่เลย `expires_on` (ใช้ `shop.codeUsable(alias)` ทุกที่ที่นับ/ขายโค้ด) ขายอันที่ใกล้หมดอายุก่อน
- คืนเงินรายการ: คืนได้ทั้งรายการที่ยังไม่ส่งและที่ส่งแล้ว (โค้ดที่ส่งไปแล้วไม่ถูกนำกลับมาขาย ไอดีที่ส่งแล้วถูกซ่อน `hidden`), หัก `spent`, คืนแต้มที่ใช้และดึงแต้มที่ได้คืนตามสัดส่วนของรายการนั้น

## 6. กติกาในโค้ด (ทำตามเสมอ)

1. **เงินเป็นจำนวนเต็มหน่วยสตางค์** (฿199 = `19900`) แสดงผลด้วย `baht()` รับจากฟอร์มด้วย `parseBaht()`
2. **ฐานข้อมูล**: ใช้ `await q.get/all/run/insert(sql, ...args)` เขียน placeholder เป็น `?` (แปลงเป็น `$1..` ให้เอง)
   - `q.insert` เติม `RETURNING id` แล้วคืน id · `q.run` คืน `{ changes }`
   - งานที่ต้องสำเร็จพร้อมกันทั้งหมด (เงิน สต็อก จองไอดี) ใส่ใน `await tx(async () => { ... })`
     ข้างใน tx ทุก query ใช้ connection เดียวกันอัตโนมัติ (AsyncLocalStorage) และมี advisory lock ให้เขียนทีละคน
   - SQL เป็น Postgres: `now()`, `interval`, `ILIKE`, `(x AT TIME ZONE 'Asia/Bangkok')::date`
     ระวังคำสงวน (`left` ต้องใส่ `"left"`) และ GROUP BY แบบเข้มงวด
   - ค่าที่ได้: COUNT/SUM/AVG เป็น Number, เวลาเป็นสตริง `'YYYY-MM-DD HH:MM:SS'` (UTC), NaN ใน args กลายเป็น NULL
   - เพิ่มคอลัมน์/ตารางใหม่: แก้ `SCHEMA_SQL` ใน `src/db.js` ใช้ `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` (รันทุกครั้งที่เปิดเซิร์ฟเวอร์) และเพิ่มชื่อตารางใน `TABLES` เพื่อเปิด RLS
3. **Route**: สร้างด้วย `asyncRouter()` (จาก `lib/web.js`) handler เป็น async ได้ error จะไปที่ error handler
   - ราคาในหลังบ้านรับผ่าน `parsePrice()` (฿0.01–฿1,000,000) · error handler แปลง error ของ Postgres (ซ้ำ/ตัวเลขเกิน/ข้อมูลหาย) จาก POST เป็นข้อความ flash แทนหน้า 500 แต่ยังควรตรวจข้อมูลเองก่อนเสมอ
   - error ที่จะแสดงให้ผู้ใช้เห็น: `throw new shop.ShopError('ข้อความไทย')` → flash แล้ว redirect กลับ
   - แจ้งผลสำเร็จ: `req.flash('ok', '...')` แล้ว `res.redirect(...)` (Post/Redirect/Get)
4. **ความปลอดภัย**
   - ทุกฟอร์ม POST ต้องมี `<input type="hidden" name="_csrf" value="<%= csrf %>">`
     ฟอร์ม multipart ตรวจ CSRF หลัง multer (`afterUpload` / `req.app.locals.csrfCheck`) ห้ามใส่ token ใน URL
   - โค้ด รหัสไอดี และข้อความส่งของ เก็บแบบเข้ารหัสเสมอ (`encrypt()`), แสดงเฉพาะเจ้าของออเดอร์/แอดมิน
   - หน้าแอดมินอยู่หลัง `requireAdmin` (เจ้าของ+พนักงาน) · หน้า/การกระทำที่เกี่ยวกับเงิน ราคา โปร รายงาน ตั้งค่า ทีมงาน และคืนเงิน เป็นของเจ้าของเท่านั้น:
     เพิ่ม path ใน `OWNER_ONLY` (ต้น `routes/admin.js`) และซ่อนเมนูใน `OWNER_MENU` (`views/admin/_top.ejs`) · view ใช้ `isOwner` ซ่อนปุ่ม · เช็ก role ที่อื่นใช้ `isStaff(u)`/`isOwner(u)` จาก `lib/web.js`
     การกระทำสำคัญในหลังบ้าน (ยืนยัน/ยกเลิก ส่งของ คืนเงิน เติมเงิน ปรับยอด/แต้ม เปลี่ยนสิทธิ์) ให้เรียก `audit.log()` ด้วย
   - ข้อมูลลูกค้าต้องกรองด้วย `user_id = req.user.id` เสมอ
   - EJS ใช้ `<%= %>` (escape) กับข้อมูลผู้ใช้ทุกครั้ง `<%- %>` ใช้กับ HTML ที่เราสร้างเองเท่านั้น (icon, stars, include)
   - CSP ไม่อนุญาต inline script → JS ใส่ใน `public/js/app.js` แล้วผูกผ่าน `data-*` attribute
   - รูปอัปโหลด: route รับไฟล์ด้วย `imageUpload()` → ตรวจ CSRF/สิทธิ์ก่อน → ค่อย `await saveImage(folder, file)` (ไม่เก็บไฟล์ถ้าคำขอถูกปฏิเสธ)
     สลิปเปิดได้เฉพาะแอดมินผ่าน `/admin/slips/:file` (server ดึงจาก bucket private) · รูปไอดี `/uploads/listings/:file` redirect ไป CDN ของ Supabase
     ลบรูปด้วย `storage.remove()` — CDN อาจยังแคชรูปที่ลบไปได้ถึง 7 วัน (ชื่อไฟล์สุ่ม ไม่มีลิงก์ไปถึงแล้ว)
5. **View**: locals ที่ใช้ได้ทุกหน้า `user, csrf, baht, icon, stars, thaiDate, asset, shopName, cartCount, flash, ORDER_STATUS, ITEM_STATUS, nav`
   + `user.notif_unread`, `user.ticket_unread` + `priceTag(refType, id, price, size)` (แสดงราคา + ราคาลด Flash Sale), `saleOf(refType, id)`, `sales`, `announce`, `tierOf(spent)`
   นับถอยหลังใช้ `data-countdown="<เวลา UTC>"` · ลิงก์ที่แอดมินพิมพ์ (แบนเนอร์/ประกาศ) ต้องผ่าน `safeLink()` (เฉพาะ `/...` หรือ `https://`)
   ลิงก์ CSS/JS ใช้ `asset('css/app.css')` (ใส่เวอร์ชันกัน cache) · สีใช้ CSS variables (`var(--accent)` ฯลฯ) ให้ทำงานทั้งสองธีม
6. **Settings** (`getSetting`) อ่านจาก cache ในหน่วยความจำ แก้ผ่าน `await setSetting()` เท่านั้น
   (ถ้าวันหนึ่งรันหลาย process ต้องเปลี่ยนวิธีนี้)
7. เพิ่มฟีเจอร์แล้ว **เพิ่มเทสต์ใน `test/shop.test.js`** และเพิ่ม URL หน้าใหม่ใน smoke test แล้วรัน `npm test` ให้ผ่านทั้งหมด

## 7. สถานะปัจจุบัน (อัปเดต 3 ธ.ค. 2026)

ทำเสร็จและทดสอบแล้ว:
- หน้าร้าน ตะกร้า คูปอง ชำระเงิน (wallet / PromptPay + สลิป) คำสั่งซื้อ กระเป๋าเงิน บัญชี
- หลังบ้านครบ: ตรวจสลิป คิวส่งของ คืนเงิน คลังโค้ด ลงขายไอดี (มีรูป) แคตตาล็อก คูปอง ลูกค้า ตั้งค่า
- รายงานยอดขาย + กำไร + CSV, ระบบรีวิว + ตอบกลับ/ซ่อน
- ย้ายฐานข้อมูลจาก SQLite ไป Supabase แล้ว และลองซื้อจริงผ่านเบราว์เซอร์แล้ว
- Flash Sale, ระดับสมาชิก + แต้ม, แบนเนอร์ + ป้ายประกาศ, โค้ดเงินสด (ลองซื้อ Flash Sale + ใช้แต้ม + กรอกโค้ดในร้านทดลองแล้ว)
- แจ้งปัญหา (ลูกค้าเปิดเรื่องจากหน้าคำสั่งซื้อ คุยกับร้านพร้อมแนบรูป แอดมินตอบที่ "ปัญหาจากลูกค้า") และจำ UID เกม (เติมอัตโนมัติ แก้ชื่อเล่น/ลบได้ที่หน้าบัญชี) — เทสต์ผ่าน 14/14
- กงล้อนำโชค: หมุนด้วยแต้ม (ไม่มีจ่ายเงินสด) + ฟรีวันละครั้งเฉพาะคนที่เคยซื้อ, จำกัดครั้ง/วัน, แอดมินตั้งรางวัล/โอกาส/จำนวน ร้านจริงมีรางวัลตั้งต้นแต่ปิดอยู่ (`wheel_enabled`=0) ร้านทดลองเปิดให้ — เทสต์ผ่าน 15/15
- แก้แล้ว: เพิ่มโค้ดในคลังแล้ว error (SELECT DISTINCT + ORDER BY ที่ Postgres ไม่รับ)
- ตรวจหลังบ้านครบทุกหน้า (4 ธ.ค. 2026) แก้แล้ว: ขายโค้ดหมดอายุ, คืนเงินของที่ส่งแล้วไม่ได้, ฟอร์มกรอกผิดขึ้นหน้าขัดข้อง, ชื่อว่างบันทึกได้, Flash Sale ซ้อนกัน, เมนูหลังบ้านบนมือถือ (พับเป็นปุ่ม ☰ < 900px), เปลี่ยนสถานะส่งของของออเดอร์ที่ยังไม่จ่าย
  + หน้าคำสั่งซื้อ/ภาพรวมแสดงเรื่องที่ลูกค้าแจ้ง, ตรวจค่าคูปอง (1–90%, จำนวนครั้งเต็มบวก, วันหมดอายุไม่ย้อนหลัง) + ลบคูปองที่ยังไม่มีคนใช้ได้, เตือนเมื่อต้นทุนสูงกว่าราคา (`savedMsg`)
- หน้ารายละเอียดลูกค้า (กดชื่อลูกค้าจากหน้าลูกค้า/คำสั่งซื้อ) + ทีมงาน: เจ้าของเพิ่มบัญชีที่สมัครแล้วเป็น "พนักงาน" ได้ (ทำงานประจำวัน แต่คืนเงิน/ปรับยอด/ราคา/โปร/รายงาน/ตั้งค่าไม่ได้) + log ใครทำอะไร (หน้าทีมงาน, หน้าคำสั่งซื้อ, หน้าลูกค้า) — เทสต์ผ่าน 16/16
- ตัวกรองไอดีเกม (หน้าแรก แท็บไอดีเกม: เกม แรงก์ ราคา สกิน ฮีโร่ คำค้น เรียงลำดับ) + แนะนำสินค้า (ขายดีตอนนี้ / ลูกค้าที่ซื้อแบบนี้ซื้ออันนี้ด้วย) — เทสต์ผ่าน 18/18
- กระดิ่งแจ้งเตือน (ไอคอนข้างตะกร้า): ยืนยันจ่าย ได้ของ ส่งไม่สำเร็จ คืนเงิน เติมเงิน ร้านตอบ ยกเลิก/หมดเวลา ร้านปรับยอด/แต้ม — เทสต์ผ่าน 17/17
- รูปสลิปและรูปไอดีเก็บบน Supabase Storage แล้ว (เทสต์อัปโหลด/ลบ/สิทธิ์ดูสลิป อยู่ในเทสต์ HTTP และลบรูปเทสต์ทิ้งเองตอนจบ)
- ร้านจริง (schema `shop`) ยังว่าง ยังไม่มีลูกค้าจริง · ร้านทดลองอยู่ใน schema `shop_demo`

ข้อควรรู้:
- ฐานข้อมูลอยู่ที่ซิดนีย์ (aws-1-ap-southeast-2) เปิดเซิร์ฟเวอร์จากไทยหน้าละ ~0.5–2 วินาที → ตอนขึ้นเว็บจริงควรวางเซิร์ฟเวอร์ใกล้ฐานข้อมูล
- `data-demo/shop.db*` เป็นไฟล์ SQLite เก่า ไม่ได้ใช้แล้ว ลบได้
- สำรองโค้ดไว้ที่ GitHub `xzylele/webshoptermgame` (สาธารณะ) branch `main` · ร้านนี้ตั้งอีเมลคนบันทึกเป็นอีเมลแทนของ GitHub (เฉพาะโปรเจกต์นี้) ห้ามใช้ Gmail จริง · ห้าม commit `.env`, `data/`, `data-demo/`
- แก้แล้ว: เคยหลุดล็อกอินเป็นบางครั้งเพราะ express-session ส่ง redirect ก่อนบันทึก session ลง DB เสร็จ → `server.js` ห่อ `res.redirect` ให้ `req.session.save()` ก่อนเสมอ (อย่าเอาออก)
- เจ้าของเคยส่งรหัสฐานข้อมูลและ Supabase secret key ในแชต → แนะนำให้เปลี่ยนแล้ว แต่ยังไม่ยืนยันว่าเปลี่ยนหรือยัง

## 8. งานที่น่าทำต่อ (เรียงตามความสำคัญ)

1. **แจ้งเตือนแอดมิน** ทาง LINE Messaging API หรือ Discord webhook เมื่อมีสลิปเข้า/ออเดอร์ใหม่/โค้ดใกล้หมด
2. **ขึ้นเว็บจริง**: เซิร์ฟเวอร์ใกล้ฐานข้อมูล, HTTPS, `COOKIE_SECURE=1`, สำรอง `SECRET_KEY`
3. **ตรวจสลิปอัตโนมัติ** (เช่น SlipOK, EasySlip) → ยืนยันออเดอร์/เติมเงินเองเมื่อยอดตรง และกันสลิปซ้ำ
4. ลืมรหัสผ่าน + ส่งอีเมล, ล็อกอินด้วย Google/LINE (อาจใช้ Supabase Auth)
5. ต่อ payment gateway (Omise / GB Prime Pay / 2C2P) และ API เติมเกมอัตโนมัติ เมื่อเจ้าของสมัครแล้ว

## 9. ไฟล์ออกแบบ

หน้าตาเว็บออกแบบไว้เป็น Design canvas: https://claude.ai/artifact/7vHx1aaV8QU6K12AKnmabr
(หน้า Home, Detail, Checkout, Orders, Mobile, Login, Wallet, Cart, Admin + Navbar) โค้ดจริงทำตามดีไซน์นี้
