// หน้าเว็บเรียก api ผ่าน path เดียวกัน (/api/..., /s/...) -> nginx ต้องส่งต่อให้ api

const form = document.getElementById('form');
const input = document.getElementById('url');
const result = document.getElementById('result');
const shortLink = document.getElementById('short');
const clicks = document.getElementById('clicks');
const refresh = document.getElementById('refresh');
const errorBox = document.getElementById('error');
const info = document.getElementById('info');

let currentCode = null;

// อ่าน JSON แบบไม่พัง: ถ้า nginx ตอบหน้า HTML (เช่น 502) จะได้เห็นเลข status แทน
async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: `HTTP ${res.status}` };
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  errorBox.textContent = '';
  try {
    const res = await fetch('/api/links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: input.value }),
    });
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    currentCode = data.code;
    const full = new URL(data.short, location.origin).href;
    shortLink.href = full;
    shortLink.textContent = full;
    clicks.textContent = '0';
    result.hidden = false;
  } catch (err) {
    errorBox.textContent = `ผิดพลาด: ${err.message}`;
  }
});

refresh.addEventListener('click', async () => {
  if (!currentCode) return;
  errorBox.textContent = '';
  try {
    const res = await fetch(`/api/links/${currentCode}`);
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    clicks.textContent = String(data.clicks);
  } catch (err) {
    errorBox.textContent = `ผิดพลาด: ${err.message}`;
  }
});

// แสดงว่า api ตัวไหนตอบ (ใช้ดูตอนมีหลาย replica ใน K8s)
async function loadInfo() {
  try {
    const res = await fetch('/api/info');
    const data = await readJson(res);
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    info.textContent = `api: ${data.hostname} · version ${data.version}`;
  } catch (err) {
    info.textContent = `api: ติดต่อไม่ได้ (${err.message})`;
  }
}

loadInfo();
