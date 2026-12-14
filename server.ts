import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { db } from './src/db/index.ts';
import {
  lineLogs,
  menuItems,
  orderItems,
  orders,
  shopSettings,
  users,
} from './src/db/schema.ts';
import { asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  hashPassword,
  signSessionToken,
  timingSafeStringEqual,
  verifyPassword,
} from './src/lib/auth-utils.ts';
import {
  AuthRequest,
  optionalAuth,
  requireAdmin,
  requireAuth,
} from './src/middleware/auth.ts';
import { generatePromptPayQrDataUrl } from './src/lib/promptpay.ts';
import {
  dispatchLinePush,
  OrderNotificationPayload,
  sendLineOrderNotification,
} from './src/lib/line-notify.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const NOODLE_TYPES = new Set([
  'เส้นเล็ก',
  'เส้นใหญ่',
  'เส้นหมี่',
  'บะหมี่',
  'วุ้นเส้น',
]);
const SPICE_LEVELS = new Set(['ไม่เผ็ด', 'เผ็ดน้อย', 'เผ็ดกลาง', 'เผ็ดมาก']);
const ORDER_STATUSES = new Set([
  'pending',
  'cooking',
  'ready',
  'completed',
  'cancelled',
]);

function isValidImageInput(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/src/assets/') || trimmed.startsWith('/assets/')) {
    return trimmed.length < 300;
  }
  if (trimmed.startsWith('data:image/')) {
    return (
      /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed) &&
      trimmed.length <= 4_500_000
    );
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function getOrInitSettings() {
  const rows = await db.select().from(shopSettings).limit(1);
  if (rows[0]) return rows[0];
  const inserted = await db
    .insert(shopSettings)
    .values({
      promptpayId: process.env.PROMPTPAY_ID?.trim() || '0812345678',
      promptpayName: 'นายไผ่ทอง ราษีทอง',
      lineNotifyOnCreate: true,
      lineNotifyOnComplete: true,
    })
    .returning();
  return inserted[0];
}

async function buildOrderPayload(orderId: number): Promise<OrderNotificationPayload | null> {
  const orderRows = await db
    .select()
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);
  const order = orderRows[0];
  if (!order) return null;

  const items = await db
    .select()
    .from(orderItems)
    .where(eq(orderItems.orderId, orderId));

  return {
    orderId: order.id,
    orderCode: order.orderCode,
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    orderType: order.orderType,
    tableNumber: order.tableNumber,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    totalAmount: order.totalAmount,
    status: order.status,
    items: items.map((i) => ({
      menuName: i.menuName,
      noodleType: i.noodleType,
      spiceLevel: i.spiceLevel,
      notes: i.notes,
      quantity: i.quantity,
      subtotal: i.subtotal,
    })),
  };
}

const app = express();
app.use(express.json({ limit: '5mb' }));

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// Download clean GitHub-ready source archive (no secrets, no node_modules, no dist)
app.get('/paithong-noodles-github.zip', (_req, res) => {
  const publicZip = path.resolve(__dirname, 'public', 'paithong-noodles-github.zip');
  const distZip = path.resolve(__dirname, 'dist', 'paithong-noodles-github.zip');
  const zipPath = fs.existsSync(publicZip) ? publicZip : distZip;
  if (!fs.existsSync(zipPath)) {
    return res.status(404).json({ error: 'ไม่พบไฟล์ ZIP' });
  }
  return res.download(zipPath, 'paithong-noodles-github.zip');
});

// Public shop info (PromptPay ID + non-sensitive status flags)
app.get('/api/shop-info', async (_req, res) => {
  try {
    const settings = await getOrInitSettings();
    const envPromptpay = process.env.PROMPTPAY_ID?.trim();
    const hasEnvPasscode = Boolean(
      process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0
    );
    const lineConfigured = Boolean(
      (process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim() ||
        settings.lineChannelAccessToken) &&
        (process.env.LINE_TARGET_ID?.trim() || settings.lineTargetId)
    );

    res.json({
      shopName: 'ก๋วยเตี๋ยวไผ่ทอง',
      ownerName: 'นายไผ่ทอง ราษีทอง',
      location: 'ตลาดนัดโรงเรียน / ชุมชนใกล้เคียง',
      slogan: 'อร่อย สดใหม่ ใส่ใจทุกชาม',
      promptpayId: envPromptpay || settings.promptpayId,
      promptpayName: settings.promptpayName,
      adminClaimed: Boolean(settings.adminPasswordHash),
      hasEnvPasscode,
      lineConfigured,
    });
  } catch (err) {
    console.error('Failed to fetch shop info:', err);
    res.status(500).json({ error: 'ไม่สามารถโหลดข้อมูลร้านได้' });
  }
});

// Public menu items
app.get('/api/menu', async (_req, res) => {
  try {
    const items = await db
      .select()
      .from(menuItems)
      .orderBy(asc(menuItems.sortOrder), asc(menuItems.id));
    res.json({ items });
  } catch (err) {
    console.error('Failed to fetch menu:', err);
    res.status(500).json({ error: 'ไม่สามารถโหลดเมนูอาหารได้' });
  }
});

// Generate real EMVCo PromptPay QR
app.post('/api/promptpay-qr', async (req, res) => {
  try {
    const amount = Number(req.body?.amount || 0);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
      return res.status(400).json({ error: 'ยอดชำระเงินไม่ถูกต้อง' });
    }
    const settings = await getOrInitSettings();
    const target = process.env.PROMPTPAY_ID?.trim() || settings.promptpayId;
    const qr = await generatePromptPayQrDataUrl(target, amount);
    res.json({
      promptpayId: target,
      promptpayName: settings.promptpayName,
      amount,
      qrDataUrl: qr.qrDataUrl,
    });
  } catch (err) {
    console.error('PromptPay QR error:', err);
    res.status(500).json({ error: 'สร้าง QR PromptPay ไม่สำเร็จ' });
  }
});

// Auth: Firebase sync
app.post('/api/auth/firebase', requireAuth, async (req: AuthRequest, res) => {
  res.json({ user: req.dbUser });
});

// Auth: Register with email or phone + password
app.post('/api/auth/register', async (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const emailRaw =
      typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const phoneRaw =
      typeof req.body?.phone === 'string'
        ? req.body.phone.replace(/[^0-9]/g, '')
        : '';
    const password =
      typeof req.body?.password === 'string' ? req.body.password : '';

    if (!name || name.length < 2 || name.length > 80) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อสมาชิก (2-80 ตัวอักษร)' });
    }
    if (!emailRaw && !phoneRaw) {
      return res.status(400).json({ error: 'กรุณากรอกอีเมลหรือเบอร์โทรศัพท์' });
    }
    if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
      return res.status(400).json({ error: 'รูปแบบอีเมลไม่ถูกต้อง' });
    }
    if (phoneRaw && (phoneRaw.length < 9 || phoneRaw.length > 12)) {
      return res.status(400).json({ error: 'เบอร์โทรศัพท์ไม่ถูกต้อง' });
    }
    if (password.length < 6 || password.length > 100) {
      return res.status(400).json({ error: 'รหัสผ่านต้องมีอย่างน้อย 6 ตัวอักษร' });
    }

    const conditions = [];
    if (emailRaw) conditions.push(eq(users.email, emailRaw));
    if (phoneRaw) conditions.push(eq(users.phone, phoneRaw));

    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(conditions.length === 2 ? or(conditions[0], conditions[1]) : conditions[0])
      .limit(1);

    if (existing[0]) {
      return res
        .status(409)
        .json({ error: 'อีเมลหรือเบอร์โทรศัพท์นี้ถูกใช้งานแล้ว กรุณาเข้าสู่ระบบ' });
    }

    const uid = `local_${crypto.randomUUID()}`;
    const passwordHash = hashPassword(password);

    const inserted = await db
      .insert(users)
      .values({
        uid,
        email: emailRaw || null,
        phone: phoneRaw || null,
        passwordHash,
        name,
        role: 'customer',
        points: 0,
      })
      .returning({
        id: users.id,
        uid: users.uid,
        email: users.email,
        phone: users.phone,
        name: users.name,
        role: users.role,
        points: users.points,
      });

    const user = inserted[0];
    const token = signSessionToken(user.uid, user.role);
    res.status(201).json({ user, token });
  } catch (err) {
    console.error('Register failed:', err);
    res.status(500).json({ error: 'สมัครสมาชิกไม่สำเร็จ กรุณาลองใหม่อีกครั้ง' });
  }
});

// Auth: Login with email or phone + password
app.post('/api/auth/login', async (req, res) => {
  try {
    const identifier =
      typeof req.body?.identifier === 'string' ? req.body.identifier.trim() : '';
    const password =
      typeof req.body?.password === 'string' ? req.body.password : '';

    if (!identifier || !password) {
      return res
        .status(400)
        .json({ error: 'กรุณากรอกอีเมล/เบอร์โทร และรหัสผ่าน' });
    }

    const normalizedEmail = identifier.toLowerCase();
    const normalizedPhone = identifier.replace(/[^0-9]/g, '');

    const rows = await db
      .select()
      .from(users)
      .where(
        normalizedPhone.length >= 9
          ? or(eq(users.email, normalizedEmail), eq(users.phone, normalizedPhone))
          : eq(users.email, normalizedEmail)
      )
      .limit(1);

    const user = rows[0];
    if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ error: 'อีเมล/เบอร์โทร หรือรหัสผ่านไม่ถูกต้อง' });
    }

    const token = signSessionToken(user.uid, user.role);
    res.json({
      user: {
        id: user.id,
        uid: user.uid,
        email: user.email,
        phone: user.phone,
        name: user.name,
        role: user.role,
        points: user.points,
      },
      token,
    });
  } catch (err) {
    console.error('Login failed:', err);
    res.status(500).json({ error: 'เข้าสู่ระบบไม่สำเร็จ กรุณาลองใหม่' });
  }
});

// Auth: Admin First-Run Claim / Passcode Verification (for /admin access)
app.post('/api/auth/admin-access', async (req, res) => {
  try {
    const passcode =
      typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (passcode.length < 6 || passcode.length > 100) {
      return res
        .status(400)
        .json({ error: 'กรุณากรอกรหัสผ่านผู้ดูแลร้านอย่างน้อย 6 ตัวอักษร' });
    }

    const settings = await getOrInitSettings();
    const envPasscode = process.env.ADMIN_PASSCODE?.trim();

    let authorized = false;
    if (envPasscode) {
      authorized = timingSafeStringEqual(passcode, envPasscode);
    } else if (!settings.adminPasswordHash) {
      // First-run bootstrap: atomically claim admin passcode in PostgreSQL
      const newHash = hashPassword(passcode);
      const updated = await db
        .update(shopSettings)
        .set({ adminPasswordHash: newHash, updatedAt: new Date() })
        .where(eq(shopSettings.id, settings.id))
        .returning();
      authorized = Boolean(updated[0]?.adminPasswordHash);
    } else {
      authorized = verifyPassword(passcode, settings.adminPasswordHash);
    }

    if (!authorized) {
      return res.status(401).json({ error: 'รหัสผ่านผู้ดูแลร้านไม่ถูกต้อง' });
    }

    const adminUid = 'admin_paithong_owner';
    const upserted = await db
      .insert(users)
      .values({
        uid: adminUid,
        email: process.env.ADMIN_EMAIL?.trim() || 'owner@paithong.local',
        name: 'นายไผ่ทอง ราษีทอง (เจ้าของร้าน)',
        role: 'admin',
        points: 0,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          role: 'admin',
          name: 'นายไผ่ทอง ราษีทอง (เจ้าของร้าน)',
        },
      })
      .returning({
        id: users.id,
        uid: users.uid,
        email: users.email,
        phone: users.phone,
        name: users.name,
        role: users.role,
        points: users.points,
      });

    const adminUser = upserted[0];
    const token = signSessionToken(adminUser.uid, 'admin');
    res.json({ user: adminUser, token });
  } catch (err) {
    console.error('Admin access error:', err);
    res.status(500).json({ error: 'ไม่สามารถยืนยันสิทธิ์ผู้ดูแลร้านได้' });
  }
});

// Auth: Current user profile
app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  res.json({ user: req.dbUser });
});

// Orders: Create new order (Member or Guest)
app.post('/api/orders', optionalAuth, async (req: AuthRequest, res) => {
  try {
    const customerName =
      typeof req.body?.customerName === 'string'
        ? req.body.customerName.trim()
        : '';
    const customerPhone =
      typeof req.body?.customerPhone === 'string'
        ? req.body.customerPhone.trim()
        : '';
    const orderType = req.body?.orderType === 'takeaway' ? 'takeaway' : 'dine_in';
    const tableNumber =
      orderType === 'dine_in' && typeof req.body?.tableNumber === 'string'
        ? req.body.tableNumber.trim().slice(0, 20)
        : null;
    const paymentMethod =
      req.body?.paymentMethod === 'promptpay' ? 'promptpay' : 'cash';
    const slipImageUrl =
      typeof req.body?.slipImageUrl === 'string' && req.body.slipImageUrl.trim()
        ? req.body.slipImageUrl.trim()
        : null;
    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];

    if (!customerName || customerName.length > 80) {
      return res.status(400).json({ error: 'กรุณากรอกชื่อผู้สั่งอาหาร' });
    }
    if (!customerPhone || customerPhone.length < 9 || customerPhone.length > 20) {
      return res.status(400).json({ error: 'กรุณากรอกเบอร์โทรศัพท์ที่ติดต่อได้' });
    }
    if (orderType === 'dine_in' && !tableNumber) {
      return res.status(400).json({ error: 'กรุณาระบุหมายเลขโต๊ะสำหรับทานที่ร้าน' });
    }
    if (paymentMethod === 'promptpay' && slipImageUrl && !isValidImageInput(slipImageUrl)) {
      return res.status(400).json({ error: 'ไฟล์รูปสลิปโอนเงินไม่ถูกต้อง' });
    }
    if (rawItems.length === 0 || rawItems.length > 50) {
      return res.status(400).json({ error: 'กรุณาเลือกเมนูอาหารอย่างน้อย 1 รายการ' });
    }

    const menuIds: number[] = Array.from(
      new Set<number>(
        rawItems
          .map((item: { menuItemId?: unknown }) => Number(item?.menuItemId))
          .filter((id: number) => Number.isInteger(id) && id > 0)
      )
    );

    if (menuIds.length === 0) {
      return res.status(400).json({ error: 'ไม่พบข้อมูลเมนูที่เลือก' });
    }

    const dbMenus = await db
      .select()
      .from(menuItems)
      .where(inArray(menuItems.id, menuIds));
    const menuMap = new Map(dbMenus.map((m) => [m.id, m]));

    let totalAmount = 0;
    let totalBowls = 0;
    const validatedItems: Array<{
      menuItemId: number;
      menuName: string;
      unitPrice: number;
      quantity: number;
      noodleType: string;
      spiceLevel: string;
      notes: string;
      subtotal: number;
    }> = [];

    for (const raw of rawItems) {
      const menuId = Number(raw?.menuItemId);
      const quantity = Number(raw?.quantity);
      const noodleType =
        typeof raw?.noodleType === 'string' && NOODLE_TYPES.has(raw.noodleType)
          ? raw.noodleType
          : 'เส้นเล็ก';
      const spiceLevel =
        typeof raw?.spiceLevel === 'string' && SPICE_LEVELS.has(raw.spiceLevel)
          ? raw.spiceLevel
          : 'เผ็ดกลาง';
      const notes =
        typeof raw?.notes === 'string' ? raw.notes.trim().slice(0, 200) : '';

      const dbMenu = menuMap.get(menuId);
      if (!dbMenu) {
        return res.status(400).json({ error: 'พบเมนูที่ไม่มีในระบบ' });
      }
      if (!dbMenu.isAvailable) {
        return res
          .status(400)
          .json({ error: `ขออภัย เมนู "${dbMenu.name}" หมดชั่วคราว` });
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        return res.status(400).json({ error: 'จำนวนชามไม่ถูกต้อง' });
      }

      const subtotal = dbMenu.price * quantity;
      totalAmount += subtotal;
      totalBowls += quantity;
      validatedItems.push({
        menuItemId: dbMenu.id,
        menuName: dbMenu.name,
        unitPrice: dbMenu.price,
        quantity,
        noodleType,
        spiceLevel,
        notes,
        subtotal,
      });
    }

    const randomCode = crypto.randomInt(1000, 9999);
    const orderCode = `PT-${randomCode}${Date.now().toString().slice(-2)}`;
    const pointsEarned = req.dbUser ? totalBowls : 0;

    const createdOrder = await db.transaction(async (tx) => {
      const insertedOrder = await tx
        .insert(orders)
        .values({
          orderCode,
          userId: req.dbUser ? req.dbUser.id : null,
          customerName,
          customerPhone,
          orderType,
          tableNumber,
          paymentMethod,
          paymentStatus: slipImageUrl ? 'paid' : 'pending',
          slipImageUrl,
          status: 'pending',
          totalAmount,
          pointsEarned,
        })
        .returning();

      const newOrder = insertedOrder[0];

      await tx.insert(orderItems).values(
        validatedItems.map((item) => ({
          orderId: newOrder.id,
          menuItemId: item.menuItemId,
          menuName: item.menuName,
          unitPrice: item.unitPrice,
          quantity: item.quantity,
          noodleType: item.noodleType,
          spiceLevel: item.spiceLevel,
          notes: item.notes,
          subtotal: item.subtotal,
        }))
      );

      if (req.dbUser && pointsEarned > 0) {
        await tx
          .update(users)
          .set({ points: sql`${users.points} + ${pointsEarned}` })
          .where(eq(users.id, req.dbUser.id));
      }

      return newOrder;
    });

    const payload = await buildOrderPayload(createdOrder.id);
    let lineStatus: string = 'skipped_unconfigured';
    if (payload) {
      const lineResult = await sendLineOrderNotification(payload, 'order_created');
      lineStatus = lineResult.status;
    }

    res.status(201).json({
      order: {
        ...createdOrder,
        items: validatedItems,
      },
      lineStatus,
    });
  } catch (err) {
    console.error('Create order error:', err);
    res.status(500).json({ error: 'บันทึกคำสั่งซื้อไม่สำเร็จ กรุณาลองใหม่' });
  }
});

// Orders: Track order by orderCode (for real-time status polling by Guest or Member)
app.get('/api/orders/track/:orderCode', async (req, res) => {
  try {
    const orderCode = req.params.orderCode.trim().toUpperCase();
    const rows = await db
      .select({
        id: orders.id,
        orderCode: orders.orderCode,
        customerName: orders.customerName,
        orderType: orders.orderType,
        tableNumber: orders.tableNumber,
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        status: orders.status,
        totalAmount: orders.totalAmount,
        pointsEarned: orders.pointsEarned,
        lineNotified: orders.lineNotified,
        createdAt: orders.createdAt,
        updatedAt: orders.updatedAt,
      })
      .from(orders)
      .where(eq(orders.orderCode, orderCode))
      .limit(1);

    const order = rows[0];
    if (!order) {
      return res.status(404).json({ error: 'ไม่พบเลขออเดอร์นี้ในระบบ' });
    }

    const items = await db
      .select()
      .from(orderItems)
      .where(eq(orderItems.orderId, order.id));

    res.json({ order: { ...order, items } });
  } catch (err) {
    console.error('Track order error:', err);
    res.status(500).json({ error: 'ไม่สามารถดึงสถานะออเดอร์ได้' });
  }
});

// Orders: Logged-in member's order history
app.get('/api/orders/my', requireAuth, async (req: AuthRequest, res) => {
  try {
    const userOrders = await db
      .select()
      .from(orders)
      .where(eq(orders.userId, req.dbUser!.id))
      .orderBy(desc(orders.createdAt))
      .limit(50);

    if (userOrders.length === 0) {
      return res.json({ orders: [] });
    }

    const orderIds = userOrders.map((o) => o.id);
    const allItems = await db
      .select()
      .from(orderItems)
      .where(inArray(orderItems.orderId, orderIds));

    const itemsByOrder = new Map<number, typeof allItems>();
    for (const item of allItems) {
      const list = itemsByOrder.get(item.orderId) || [];
      list.push(item);
      itemsByOrder.set(item.orderId, list);
    }

    res.json({
      orders: userOrders.map((o) => ({
        ...o,
        items: itemsByOrder.get(o.id) || [],
      })),
    });
  } catch (err) {
    console.error('Fetch my orders error:', err);
    res.status(500).json({ error: 'ไม่สามารถโหลดประวัติการสั่งซื้อได้' });
  }
});

// ==================== ADMIN ROUTES ====================

app.get(
  '/api/admin/orders',
  requireAuth,
  requireAdmin,
  async (_req: AuthRequest, res) => {
    try {
      const allOrders = await db
        .select()
        .from(orders)
        .orderBy(desc(orders.createdAt))
        .limit(100);

      if (allOrders.length === 0) {
        return res.json({ orders: [] });
      }

      const orderIds = allOrders.map((o) => o.id);
      const allItems = await db
        .select()
        .from(orderItems)
        .where(inArray(orderItems.orderId, orderIds));

      const itemsByOrder = new Map<number, typeof allItems>();
      for (const item of allItems) {
        const list = itemsByOrder.get(item.orderId) || [];
        list.push(item);
        itemsByOrder.set(item.orderId, list);
      }

      res.json({
        orders: allOrders.map((o) => ({
          ...o,
          items: itemsByOrder.get(o.id) || [],
        })),
      });
    } catch (err) {
      console.error('Admin orders error:', err);
      res.status(500).json({ error: 'ไม่สามารถโหลดรายการออเดอร์ได้' });
    }
  }
);

app.patch(
  '/api/admin/orders/:id/status',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const orderId = Number(req.params.id);
      const nextStatus =
        typeof req.body?.status === 'string' ? req.body.status.trim() : '';
      const paymentStatus =
        req.body?.paymentStatus === 'paid' || req.body?.paymentStatus === 'pending'
          ? req.body.paymentStatus
          : undefined;

      if (!Number.isInteger(orderId) || orderId <= 0) {
        return res.status(400).json({ error: 'รหัสออเดอร์ไม่ถูกต้อง' });
      }
      if (nextStatus && !ORDER_STATUSES.has(nextStatus)) {
        return res.status(400).json({ error: 'สถานะออเดอร์ไม่ถูกต้อง' });
      }

      const updateValues: Partial<typeof orders.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (nextStatus) updateValues.status = nextStatus;
      if (paymentStatus) updateValues.paymentStatus = paymentStatus;
      if (nextStatus === 'completed' && !paymentStatus) {
        updateValues.paymentStatus = 'paid';
      }

      const updated = await db
        .update(orders)
        .set(updateValues)
        .where(eq(orders.id, orderId))
        .returning();

      if (!updated[0]) {
        return res.status(404).json({ error: 'ไม่พบออเดอร์นี้' });
      }

      let lineStatus: string | null = null;
      if (nextStatus === 'completed') {
        const payload = await buildOrderPayload(orderId);
        if (payload) {
          const result = await sendLineOrderNotification(payload, 'order_completed');
          lineStatus = result.status;
        }
      }

      res.json({ order: updated[0], lineStatus });
    } catch (err) {
      console.error('Update order status error:', err);
      res.status(500).json({ error: 'อัปเดตสถานะออเดอร์ไม่สำเร็จ' });
    }
  }
);

app.post(
  '/api/admin/orders/:id/notify-line',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const orderId = Number(req.params.id);
      if (!Number.isInteger(orderId) || orderId <= 0) {
        return res.status(400).json({ error: 'รหัสออเดอร์ไม่ถูกต้อง' });
      }
      const payload = await buildOrderPayload(orderId);
      if (!payload) {
        return res.status(404).json({ error: 'ไม่พบออเดอร์นี้' });
      }
      const eventType =
        payload.status === 'completed' ? 'order_completed' : 'order_created';
      const result = await sendLineOrderNotification(payload, eventType, true);
      res.json(result);
    } catch (err) {
      console.error('Manual LINE notify error:', err);
      res.status(500).json({ error: 'ส่งแจ้งเตือน LINE ไม่สำเร็จ' });
    }
  }
);

// Admin Menu CRUD
app.post(
  '/api/admin/menu',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      const description =
        typeof req.body?.description === 'string'
          ? req.body.description.trim()
          : '';
      const price = Number(req.body?.price);
      const category =
        typeof req.body?.category === 'string' && req.body.category.trim()
          ? req.body.category.trim()
          : 'ก๋วยเตี๋ยว';
      const imageUrl =
        typeof req.body?.imageUrl === 'string' && req.body.imageUrl.trim()
          ? req.body.imageUrl.trim()
          : '/src/assets/images/menu_pork_noodle_1796006555096.jpg';
      const isAvailable = req.body?.isAvailable !== false;

      if (!name || name.length > 80) {
        return res.status(400).json({ error: 'กรุณากรอกชื่อเมนู' });
      }
      if (!Number.isInteger(price) || price < 1 || price > 10000) {
        return res.status(400).json({ error: 'กรุณากรอกราคาที่ถูกต้อง' });
      }
      if (!isValidImageInput(imageUrl)) {
        return res.status(400).json({ error: 'รูปภาพเมนูไม่ถูกต้อง' });
      }

      const inserted = await db
        .insert(menuItems)
        .values({
          name,
          description: description || 'อร่อย สดใหม่ ใส่ใจทุกชาม',
          price,
          category,
          imageUrl,
          isAvailable,
          sortOrder: 99,
        })
        .returning();

      res.status(201).json({ item: inserted[0] });
    } catch (err) {
      console.error('Create menu error:', err);
      res.status(500).json({ error: 'เพิ่มเมนูไม่สำเร็จ' });
    }
  }
);

app.put(
  '/api/admin/menu/:id',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'รหัสเมนูไม่ถูกต้อง' });
      }

      const updates: Partial<typeof menuItems.$inferInsert> = {};
      if (typeof req.body?.name === 'string' && req.body.name.trim()) {
        updates.name = req.body.name.trim().slice(0, 80);
      }
      if (typeof req.body?.description === 'string') {
        updates.description = req.body.description.trim().slice(0, 300);
      }
      if (req.body?.price !== undefined) {
        const price = Number(req.body.price);
        if (!Number.isInteger(price) || price < 1 || price > 10000) {
          return res.status(400).json({ error: 'ราคาไม่ถูกต้อง' });
        }
        updates.price = price;
      }
      if (typeof req.body?.category === 'string' && req.body.category.trim()) {
        updates.category = req.body.category.trim().slice(0, 40);
      }
      if (typeof req.body?.isAvailable === 'boolean') {
        updates.isAvailable = req.body.isAvailable;
      }
      if (typeof req.body?.imageUrl === 'string' && req.body.imageUrl.trim()) {
        if (!isValidImageInput(req.body.imageUrl.trim())) {
          return res.status(400).json({ error: 'รูปภาพเมนูไม่ถูกต้อง' });
        }
        updates.imageUrl = req.body.imageUrl.trim();
      }

      const updated = await db
        .update(menuItems)
        .set(updates)
        .where(eq(menuItems.id, id))
        .returning();

      if (!updated[0]) {
        return res.status(404).json({ error: 'ไม่พบเมนูนี้' });
      }
      res.json({ item: updated[0] });
    } catch (err) {
      console.error('Update menu error:', err);
      res.status(500).json({ error: 'แก้ไขเมนูไม่สำเร็จ' });
    }
  }
);

app.delete(
  '/api/admin/menu/:id',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'รหัสเมนูไม่ถูกต้อง' });
      }
      const deleted = await db
        .delete(menuItems)
        .where(eq(menuItems.id, id))
        .returning();
      if (!deleted[0]) {
        return res.status(404).json({ error: 'ไม่พบเมนูนี้' });
      }
      res.json({ deletedId: id });
    } catch (err) {
      console.error('Delete menu error:', err);
      res.status(500).json({ error: 'ลบเมนูไม่สำเร็จ' });
    }
  }
);

// Admin Sales Analytics
app.get(
  '/api/admin/analytics',
  requireAuth,
  requireAdmin,
  async (_req: AuthRequest, res) => {
    try {
      const allOrders = await db.select().from(orders);
      const allItems = await db.select().from(orderItems);

      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

      const nonCancelled = allOrders.filter((o) => o.status !== 'cancelled');
      const todayRevenue = nonCancelled
        .filter((o) => new Date(o.createdAt) >= startOfToday)
        .reduce((sum, o) => sum + o.totalAmount, 0);
      const monthRevenue = nonCancelled
        .filter((o) => new Date(o.createdAt) >= startOfMonth)
        .reduce((sum, o) => sum + o.totalAmount, 0);
      const totalRevenue = nonCancelled.reduce((sum, o) => sum + o.totalAmount, 0);

      const validOrderIds = new Set(nonCancelled.map((o) => o.id));
      const bowlsMap = new Map<string, { name: string; bowls: number; revenue: number }>();
      let totalBowls = 0;

      for (const item of allItems) {
        if (!validOrderIds.has(item.orderId)) continue;
        totalBowls += item.quantity;
        const curr = bowlsMap.get(item.menuName) || {
          name: item.menuName,
          bowls: 0,
          revenue: 0,
        };
        curr.bowls += item.quantity;
        curr.revenue += item.subtotal;
        bowlsMap.set(item.menuName, curr);
      }

      const topMenus = Array.from(bowlsMap.values()).sort((a, b) => b.bowls - a.bowls);

      res.json({
        todayRevenue,
        monthRevenue,
        totalRevenue,
        totalBowls,
        totalOrders: nonCancelled.length,
        completedOrders: nonCancelled.filter((o) => o.status === 'completed').length,
        activeOrders: nonCancelled.filter(
          (o) => o.status === 'pending' || o.status === 'cooking' || o.status === 'ready'
        ).length,
        topMenus,
      });
    } catch (err) {
      console.error('Analytics error:', err);
      res.status(500).json({ error: 'ไม่สามารถคำนวณสถิติยอดขายได้' });
    }
  }
);

// Admin Settings & LINE Logs
app.get(
  '/api/admin/settings',
  requireAuth,
  requireAdmin,
  async (_req: AuthRequest, res) => {
    try {
      const settings = await getOrInitSettings();
      const logs = await db
        .select()
        .from(lineLogs)
        .orderBy(desc(lineLogs.createdAt))
        .limit(25);

      const envToken = process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim() || '';
      const envTarget = process.env.LINE_TARGET_ID?.trim() || '';
      const activeToken = envToken || settings.lineChannelAccessToken;
      const activeTarget = envTarget || settings.lineTargetId;

      res.json({
        settings: {
          promptpayId: process.env.PROMPTPAY_ID?.trim() || settings.promptpayId,
          promptpayName: settings.promptpayName,
          hasLineToken: Boolean(activeToken),
          lineTokenPreview: activeToken
            ? `••••${activeToken.slice(-4)}`
            : '',
          lineTargetId: activeTarget,
          usingEnvLineConfig: Boolean(envToken && envTarget),
          lineNotifyOnCreate: settings.lineNotifyOnCreate,
          lineNotifyOnComplete: settings.lineNotifyOnComplete,
        },
        logs,
      });
    } catch (err) {
      console.error('Get admin settings error:', err);
      res.status(500).json({ error: 'ไม่สามารถโหลดการตั้งค่าได้' });
    }
  }
);

app.put(
  '/api/admin/settings',
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res) => {
    try {
      const settings = await getOrInitSettings();
      const updates: Partial<typeof shopSettings.$inferInsert> = {
        updatedAt: new Date(),
      };

      if (typeof req.body?.promptpayId === 'string' && req.body.promptpayId.trim()) {
        updates.promptpayId = req.body.promptpayId.replace(/[^0-9]/g, '').slice(0, 15);
      }
      if (typeof req.body?.promptpayName === 'string' && req.body.promptpayName.trim()) {
        updates.promptpayName = req.body.promptpayName.trim().slice(0, 80);
      }
      if (
        typeof req.body?.lineChannelAccessToken === 'string' &&
        req.body.lineChannelAccessToken.trim()
      ) {
        updates.lineChannelAccessToken = req.body.lineChannelAccessToken.trim();
      }
      if (typeof req.body?.lineTargetId === 'string') {
        updates.lineTargetId = req.body.lineTargetId.trim().slice(0, 120);
      }
      if (typeof req.body?.lineNotifyOnCreate === 'boolean') {
        updates.lineNotifyOnCreate = req.body.lineNotifyOnCreate;
      }
      if (typeof req.body?.lineNotifyOnComplete === 'boolean') {
        updates.lineNotifyOnComplete = req.body.lineNotifyOnComplete;
      }

      await db
        .update(shopSettings)
        .set(updates)
        .where(eq(shopSettings.id, settings.id));

      res.json({ ok: true });
    } catch (err) {
      console.error('Save admin settings error:', err);
      res.status(500).json({ error: 'บันทึกการตั้งค่าไม่สำเร็จ' });
    }
  }
);

app.post(
  '/api/admin/line-test',
  requireAuth,
  requireAdmin,
  async (_req: AuthRequest, res) => {
    try {
      const settings = await getOrInitSettings();
      const token =
        process.env.LINE_CHANNEL_ACCESS_TOKEN?.trim() ||
        settings.lineChannelAccessToken;
      const targetId =
        process.env.LINE_TARGET_ID?.trim() || settings.lineTargetId;

      const testMsg =
        '🍜 ทดสอบการเชื่อมต่อ LINE Messaging API สำเร็จ!\nร้านก๋วยเตี๋ยวไผ่ทอง (โดย นายไผ่ทอง ราษีทอง)\nระบบพร้อมส่งแจ้งเตือนออเดอร์เรียลไทม์แล้วครับ';

      if (!token || !targetId) {
        await db.insert(lineLogs).values({
          orderCode: 'TEST',
          eventType: 'test',
          message: testMsg,
          status: 'skipped_unconfigured',
          errorDetail: 'ยังไม่ได้กรอก LINE Channel Access Token หรือ Target ID',
        });
        return res.status(400).json({
          error: 'กรุณากรอก LINE Channel Access Token และ Target User/Group ID ก่อนทดสอบ',
        });
      }

      const result = await dispatchLinePush(targetId, token, testMsg);
      await db.insert(lineLogs).values({
        orderCode: 'TEST',
        eventType: 'test',
        message: testMsg,
        status: result.ok ? 'sent' : 'failed',
        errorDetail: result.error || null,
      });

      if (!result.ok) {
        return res.status(502).json({ error: result.error || 'ส่งข้อความ LINE ไม่สำเร็จ' });
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('LINE test error:', err);
      res.status(500).json({ error: 'ทดสอบส่ง LINE ไม่สำเร็จ' });
    }
  }
);

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).send('Not found');
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Pai Thong Noodles server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
