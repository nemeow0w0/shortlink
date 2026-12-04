// shortlink-api: ย่อลิงก์ เก็บข้อมูลใน Redis
// key ใน Redis:  link:<code>   = ลิงก์ยาว
//               clicks:<code> = จำนวนคลิก

const express = require('express');
const { createClient } = require('redis');
const crypto = require('node:crypto');
const os = require('node:os');

const PORT = Number(process.env.PORT || 3000);
const VERSION = process.env.APP_VERSION || 'dev';

const CODE_LENGTH = 6;
const CODE_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const CODE_RE = /^[A-Za-z0-9]{6}$/;
const MAX_URL_LENGTH = 2048;

// ---------- Redis ----------
const redis = createClient({
  socket: {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT || 6379),
    connectTimeout: 3000,
  },
  password: process.env.REDIS_PASSWORD || undefined,
  // redis ล่ม = คำสั่ง error ทันที (ไม่ค้างรอ) -> ตอบ 503 ได้เร็ว
  disableOfflineQueue: true,
});

// ต้องมี listener 'error' ไม่งั้น node จะ crash ตอน redis หลุด
// บาง error ไม่มี message (เช่น ECONNREFUSED หลาย IP) -> ใช้ code แทน
redis.on('error', (err) => console.error(`redis error: ${err.message || err.code || err.name}`));
redis.on('ready', () => console.log('redis ready'));

// ---------- helpers ----------
function newCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  }
  return code;
}

// รับเฉพาะ http/https และยาวไม่เกิน 2048 ตัวอักษร
function cleanUrl(input) {
  if (typeof input !== 'string' || input.length > MAX_URL_LENGTH) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.href;
  } catch {
    return null;
  }
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10kb' }));

// log ทุก request (ยกเว้น health check จะได้ไม่รก)
// from = IP ที่ต่อเข้ามาตรง ๆ, xff = header X-Forwarded-For (proxy ใส่ให้)
app.use((req, res, next) => {
  if (req.path === '/health' || req.path === '/live') return next();
  res.on('finish', () => {
    const xff = req.get('x-forwarded-for') || '-';
    console.log(`${req.method} ${req.originalUrl} ${res.statusCode} from=${req.socket.remoteAddress} xff=${xff}`);
  });
  next();
});

// process ยังทำงานอยู่ไหม (ไม่เช็ค redis)
app.get('/live', (req, res) => {
  res.json({ status: 'ok' });
});

// พร้อมรับงานไหม (เช็ค redis ด้วย)
app.get('/health', async (req, res) => {
  if (!redis.isReady) {
    return res.status(503).json({ status: 'down', redis: 'not ready' });
  }
  try {
    await redis.ping();
    res.json({ status: 'ok', redis: 'ok' });
  } catch (err) {
    res.status(503).json({ status: 'down', redis: err.message });
  }
});

// ข้อมูลเครื่อง + สิ่งที่ api "เห็น" จาก request (ใช้ดูผลของ proxy header)
app.get('/api/info', (req, res) => {
  res.json({
    hostname: os.hostname(),
    version: VERSION,
    request: {
      from: req.socket.remoteAddress,
      host: req.get('host') || null,
      xForwardedFor: req.get('x-forwarded-for') || null,
      xForwardedProto: req.get('x-forwarded-proto') || null,
    },
  });
});

// สร้างลิงก์สั้น  body: {"url": "https://..."}
app.post('/api/links', async (req, res) => {
  const url = cleanUrl(req.body?.url);
  if (!url) {
    return res.status(400).json({ error: `url must be http(s) and at most ${MAX_URL_LENGTH} chars` });
  }
  // สุ่มโค้ด ถ้าชนของเดิม (NX = set เฉพาะเมื่อยังไม่มี key) ลองใหม่สูงสุด 5 ครั้ง
  for (let i = 0; i < 5; i++) {
    const code = newCode();
    const result = await redis.set(`link:${code}`, url, { condition: 'NX' });
    if (result === 'OK') {
      return res.status(201).json({ code, short: `/s/${code}`, url });
    }
  }
  res.status(500).json({ error: 'could not create code, try again' });
});

// ดูข้อมูลลิงก์ + จำนวนคลิก
app.get('/api/links/:code', async (req, res) => {
  const { code } = req.params;
  if (!CODE_RE.test(code)) return res.status(404).json({ error: 'not found' });
  const [url, clicks] = await Promise.all([
    redis.get(`link:${code}`),
    redis.get(`clicks:${code}`),
  ]);
  if (!url) return res.status(404).json({ error: 'not found' });
  res.json({ code, url, clicks: Number(clicks || 0) });
});

// เปิดลิงก์สั้น -> นับคลิก -> redirect 302 ไปลิงก์ยาว
app.get('/s/:code', async (req, res) => {
  const { code } = req.params;
  if (!CODE_RE.test(code)) return res.status(404).json({ error: 'not found' });
  const url = await redis.get(`link:${code}`);
  if (!url) return res.status(404).json({ error: 'not found' });
  await redis.incr(`clicks:${code}`);
  res.redirect(302, url);
});

// path อื่น ๆ
app.use((req, res) => {
  res.status(404).json({ error: 'not found' });
});

// error กลาง: redis ล่ม = 503, JSON พัง = 400, อื่น ๆ = 500
app.use((err, req, res, _next) => {
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
    return res.status(err.status || 400).json({ error: 'bad request body' });
  }
  if (!redis.isReady) {
    return res.status(503).json({ error: 'redis unavailable' });
  }
  console.error(`error: ${err.message}`);
  res.status(500).json({ error: 'internal error' });
});

// ---------- start ----------
// เปิด HTTP ก่อน แล้วค่อยต่อ redis (redis ยังไม่มา = /health ตอบ 503 แต่ api ไม่ตาย)
const server = app.listen(PORT, (err) => {
  if (err) throw err;
  console.log(`shortlink-api listening on ${PORT} (version ${VERSION})`);
});

redis.connect().catch((err) => console.error(`redis connect stopped: ${err.message}`));

// ---------- graceful shutdown ----------
// docker stop / kubectl ส่ง SIGTERM -> หยุดรับ request ใหม่ ปิดของเก่าให้จบ แล้วค่อยออก
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);
  server.close(() => {
    try {
      redis.destroy();
    } catch {
      // ยังไม่เคยต่อติด ก็ไม่ต้องปิด
    }
    console.log('bye');
    process.exit(0);
  });
  // กันค้าง: 10 วินาทีแล้วยังไม่จบ บังคับออก
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
