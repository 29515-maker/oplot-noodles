# ก๋วยเตี๋ยวไผ่ทอง (Pai Thong Noodles) — Full-Stack Online Ordering

เว็บแอปพลิเคชันสั่งอาหารออนไลน์แบบ Full-Stack สำหรับร้าน **"ก๋วยเตี๋ยวไผ่ทอง"** โดย **นายไผ่ทอง ราษีทอง**  
สถานที่ตั้ง: ตลาดนัดโรงเรียน / ชุมชนใกล้เคียง · สโลแกน: *"อร่อย สดใหม่ ใส่ใจทุกชาม"*

## ฟีเจอร์หลัก

### 1. หน้าบ้านสำหรับลูกค้า (Customer Flow)
- **หน้าแรกและเมนูอาหาร**: แสดงเมนูแนะนำจากฐานข้อมูล PostgreSQL พร้อมตัวกรองหมวดหมู่และสถานะพร้อมขาย/หมดชั่วคราว
  1. ก๋วยเตี๋ยวหมู — 40 บาท
  2. ก๋วยเตี๋ยวไก่ — 40 บาท
  3. ก๋วยเตี๋ยวเนื้อ — 45 บาท
  4. ก๋วยเตี๋ยวต้มยำ — 45 บาท
  5. ก๋วยเตี๋ยวเย็นตาโฟ — 50 บาท
- **ปรับแต่งชามก๋วยเตี๋ยว (Customization)**: เลือกประเภทเส้น (`เส้นเล็ก`, `เส้นใหญ่`, `เส้นหมี่`, `บะหมี่`, `วุ้นเส้น`), ระดับความเผ็ด, หมายเหตุเพิ่มเติม (เช่น ไม่ใส่ผัก, ไม่ใส่กระเทียมเจียว) และสั่งเพิ่มต่อเนื่องในตะกร้าได้ไม่จำกัด
- **ชำระเงิน (Checkout)**: รองรับทั้งทานที่ร้าน (ระบุเลขโต๊ะ) และรับกลับบ้าน พร้อมสร้าง **QR PromptPay** ตามยอดจริงและอัปโหลดสลิปโอนเงิน หรือเลือกชำระเงินสดหน้าร้าน
- **ติดตามสถานะเรียลไทม์**: ดูความคืบหน้า (`รอรับออเดอร์` → `กำลังปรุงสดใหม่` → `พร้อมเสิร์ฟ / รับอาหาร` → `เสร็จสิ้น`)

### 2. ระบบสมาชิก (Authentication & Profile)
- สมัครสมาชิกและเข้าสู่ระบบด้วย **อีเมล/เบอร์โทรศัพท์ + รหัสผ่าน** (`scrypt` + HMAC Bearer session) หรือ **Google Sign-In** (Firebase Authentication)
- หน้าโปรไฟล์ลูกค้าแสดงแต้มสะสม ประวัติคำสั่งซื้อ และสถานะออเดอร์ล่าสุดแบบเรียลไทม์
- รองรับลูกค้าสั่งด่วนหน้าร้านแบบ Guest โดยไม่ต้องล็อกอิน

### 3. ระบบหลังบ้านเจ้าของร้าน (`/admin`) & แจ้งเตือน LINE
- ป้องกันสิทธิ์เฉพาะบัญชี Admin (`role === 'admin'`)
- **จัดการออเดอร์สด**: ดูรายการออเดอร์ใหม่เรียลไทม์ ตรวจสลิปโอนเงิน และกดอัปเดตสถานะ
- **จัดการเมนู (CRUD)**: เพิ่ม แก้ไขราคา อัปโหลดรูปภาพ เปิด/ปิดสถานะสินค้าหมด และลบเมนู
- **สรุปยอดขาย**: ยอดขายรายวัน/รายเดือน จำนวนชามที่ขายได้ทั้งหมด และอันดับเมนูขายดี
- **แจ้งเตือนผ่าน LINE Messaging API**: ส่งข้อความรายละเอียดออเดอร์เข้า LINE อัตโนมัติเมื่อลูกค้าสั่งซื้อสำเร็จและเมื่อออเดอร์เสร็จสมบูรณ์ พร้อมบันทึกประวัติการส่ง (`line_logs`)

## Tech Stack
- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS v4, Lucide Icons
- **Backend**: Express (`server.ts`), Node.js
- **Database & ORM**: PostgreSQL (Cloud SQL), Drizzle ORM (`src/db/schema.ts`)
- **Authentication**: Firebase Auth + Server-side `scrypt` / HMAC session
- **Integrations**: Thai EMVCo PromptPay QR (`qrcode`), LINE Messaging API

## โครงสร้างไฟล์สำคัญ
```text
├── server.ts                  # Express backend API & Vite middleware
├── src/
│   ├── App.tsx                # Main SPA router & layout
│   ├── db/
│   │   ├── schema.ts          # Drizzle PostgreSQL schema
│   │   ├── drizzle.config.ts  # Drizzle Kit configuration
│   │   └── index.ts           # PostgreSQL connection pool
│   ├── lib/
│   │   ├── auth-utils.ts      # scrypt hashing & HMAC session tokens
│   │   ├── firebase.ts        # Firebase Client SDK
│   │   ├── firebase-admin.ts  # Firebase Admin SDK
│   │   ├── line-notify.ts     # LINE Messaging API push notification
│   │   └── promptpay.ts       # Thai EMVCo PromptPay QR generator
│   ├── middleware/auth.ts     # Auth & Admin RBAC middleware
│   └── components/            # UI Components (Menu, Customizer, Cart, Tracking, Profile, Admin)
├── sql/schema.sql             # Standalone PostgreSQL DDL & initial menu seed
└── .env.example               # ตัวอย่าง Environment Variables
```

## การติดตั้งและรันโปรเจกต์

1. ติดตั้ง Dependencies:
   ```bash
   npm install
   ```
2. ตั้งค่า Environment Variables จาก `.env.example` (สร้างไฟล์ `.env` สำหรับรันในเครื่อง และ **ห้าม** commit `.env` ขึ้น GitHub):
   - ค่าเชื่อมต่อ PostgreSQL: `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD`, `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD`
   - ค่า LINE Messaging API: `LINE_CHANNEL_ACCESS_TOKEN`, `LINE_TARGET_ID`
   - ค่า PromptPay & Admin: `PROMPTPAY_ID`, `ADMIN_EMAIL`, `ADMIN_PASSCODE`, `SESSION_SECRET`
3. อัปเดต Schema และ Seed เมนูตั้งต้น:
   ```bash
   npx drizzle-kit push --config=src/db/drizzle.config.ts
   ```
   *(หรือนำเข้าไฟล์ `sql/schema.sql` ลง PostgreSQL โดยตรง)*
4. รัน Development Server:
   ```bash
   npm run dev
   ```
5. Build สำหรับ Production และรัน:
   ```bash
   npm run build
   npm start
   ```
