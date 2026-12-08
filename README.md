# shortlink

เว็บย่อลิงก์: ใส่ลิงก์ยาว ได้ลิงก์สั้น `/s/<code>` และนับจำนวนคลิกได้

โปรเจกต์ฝึก DevSecOps สร้างครบตั้งแต่ Docker Compose, CI, Kubernetes (k3s), NetworkPolicy ไปจนถึง Ingress + TLS

## ภาพรวม

```
browser ──https──> Traefik (Ingress, TLS, http→https)
                      │
                      ▼
                web: nginx ×2 ── /api/*, /s/* ──> api: Node.js ×2 ──> redis (AOF + PVC)
                (ไฟล์หน้าเว็บ)                     (Express 5)
```

| ส่วน | image | หน้าที่ |
|---|---|---|
| web | `nginx/nginx-unprivileged` + ไฟล์ใน `web/` | ส่งหน้าเว็บ และส่งต่อ `/api/`, `/s/`, `/health` ไปให้ api |
| api | `node:26-alpine` + `api/index.js` | สร้างลิงก์ redirect และนับคลิก |
| redis | `redis:8.12.0-alpine3.23` | เก็บข้อมูล มีรหัสผ่าน และเปิด AOF เขียนลง disk |

## API

| Method | Path | ทำอะไร |
|---|---|---|
| `POST` | `/api/links` | body `{"url":"https://..."}` → `201 {code, short, url}` |
| `GET` | `/s/:code` | นับคลิก แล้ว `302` ไปลิงก์จริง |
| `GET` | `/api/links/:code` | ดูลิงก์และจำนวนคลิก |
| `GET` | `/api/info` | ชื่อ pod, version และ header ที่ api เห็น (ใช้ดูว่า proxy ส่งอะไรมา) |
| `GET` | `/health` | เช็ค redis: `200` หรือ `503` (ใช้เป็น readiness) |
| `GET` | `/live` | เช็คแค่ว่า process ยังทำงานอยู่ (ใช้เป็น liveness) |

ตัวแปร env ของ api: `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `PORT` (ค่าเริ่มต้น 3000), `APP_VERSION`

## ความปลอดภัยที่ทำไว้

- **ทุก container รันเป็น non-root** (api 1000, web 101, redis 999) และ namespace บังคับ Pod Security `restricted`
- ทุก container: ตัด capabilities ทั้งหมด (`drop ALL`), ไม่ให้ยกระดับสิทธิ์, ใช้ seccomp `RuntimeDefault` และปิด `automountServiceAccountToken`
- **api กับ web ใช้ `readOnlyRootFilesystem`** ส่วน nginx ต้องเขียนไฟล์ชั่วคราว จึงให้เขียนได้เฉพาะ `emptyDir` ที่ `/tmp`
- **NetworkPolicy ปิดทุกทางเป็นค่าเริ่มต้น** แล้วเปิดเฉพาะ: ใครก็ได้ → web:8080, web → api:3000, api → redis:6379
- **รหัส redis และ TLS key** สร้างด้วย `openssl` บนเครื่องที่รัน แล้วเก็บเป็น Secret ไม่มีอยู่ใน Git
- **image ใน K8s อ้างด้วย digest** (`@sha256:...`) ไม่ใช้ tag
- **HTTPS ผ่าน Traefik** และเด้ง http → https อัตโนมัติ (301)
  - Traefik เขียนทับ `X-Forwarded-*` ที่คนข้างนอกส่งมา
  - nginx ส่ง `X-Forwarded-Proto` ต่อให้ api ผ่าน `map`
- ตั้ง resource requests / limits ไว้ทุก container

## CI (GitHub Actions)

ทำงานทุกครั้งที่ push ขึ้น `main` ตามลำดับนี้ ขั้นไหนพัง ขั้นหลังจากนั้นจะไม่ทำ:

**Gitleaks** (หาความลับใน Git) → build api + web → **Trivy** (HIGH/CRITICAL = fail) ทั้ง 2 image → push ขึ้น GHCR โดยใช้ tag เป็นเลข commit

ต้องสแกน**ทั้ง 2 image ให้ผ่านก่อน** ถึงจะ push ตัวไหนได้

## รันด้วย Docker Compose (ใช้ทดสอบในเครื่อง)

```bash
( umask 077; printf 'REDIS_PASSWORD=%s\n' "$(openssl rand -base64 24)" > .env )
docker compose up -d --build
curl http://127.0.0.1:8085/health
```

compose เปิดแค่ web ที่ `127.0.0.1:8085` ส่วน api กับ redis ไม่ได้เปิด port ออกมา

## รันบน Kubernetes (k3s)

**สิ่งที่ต้องมีก่อน:** k3s ที่เปิด Traefik อยู่ (**ห้าม**ติดตั้งด้วย `--disable traefik`)

ทำตามลำดับนี้ บนเครื่องที่รัน k3s:

```bash
# 1. namespace ก่อน (kubectl apply -f k8s/ จะเรียงไฟล์ตามตัวอักษร)
kubectl apply -f k8s/namespace.yaml

# 2. รหัส redis (สร้างแล้วเก็บเลย ไม่แสดงบนจอ)
kubectl create secret generic redis -n shortlink --from-literal=REDIS_PASSWORD="$(openssl rand -hex 32)"

# 3. TLS cert แบบเซ็นเอง อายุ 90 วัน (เก็บไฟล์ไว้นอก repo)
mkdir -p ~/secrets/shortlink-tls && chmod 700 ~/secrets/shortlink-tls
( umask 077; openssl req -x509 -newkey rsa:2048 -noenc -days 90 \
    -subj "/CN=lab01.mshome.net" -addext "subjectAltName=DNS:lab01.mshome.net" \
    -keyout ~/secrets/shortlink-tls/tls.key -out ~/secrets/shortlink-tls/tls.crt )
kubectl create secret tls web-tls -n shortlink \
    --cert=$HOME/secrets/shortlink-tls/tls.crt --key=$HOME/secrets/shortlink-tls/tls.key

# 4. ที่เหลือทั้งหมด
kubectl apply -f k8s/
kubectl get pods -n shortlink   # web 2, api 2, redis 1 ต้องเป็น 1/1 ทุกตัว
```

แล้วเปิด `https://lab01.mshome.net` เบราว์เซอร์จะเตือนเพราะ cert เซ็นเอง ซึ่งเป็นเรื่องปกติใน lab

### อัปเดตเวอร์ชัน

1. push โค้ด แล้วรอ CI เขียว
2. copy digest จาก log ของ step "Push ... Image"
3. แก้ `image:` ใน `k8s/api.yaml` หรือ `k8s/web.yaml` แล้ว push
4. บนเครื่องที่รัน k3s: `git pull && kubectl apply -f k8s/` แล้วรอ `kubectl rollout status deploy/<ชื่อ> -n shortlink`

### ⚠️ ต้องดูแลต่อ

- **cert หมดอายุ 2027-03-07** ให้สร้างไฟล์ใหม่ (ขั้น 3) แล้วอัปเดต Secret แบบไม่ต้องลบของเดิม:
  `kubectl create secret tls web-tls -n shortlink --cert=... --key=... --dry-run=client -o yaml | kubectl apply -f -`
- ถ้าเป็นงานจริง: ใช้โดเมนจริงกับ Let's Encrypt ผ่าน cert-manager ซึ่งต่ออายุให้อัตโนมัติ

## ผลทดสอบ (ทดสอบจริง 2026-12-07 ถึง 08)

| เรื่อง | ทดสอบ | ผล |
|---|---|---|
| Compose | `down` แล้ว `up` ใหม่ | ลิงก์เดิมยังอยู่ (named volume) ✅ |
| CI | Trivy สแกน web image | 27 → 0 HIGH/CRITICAL หลังเปลี่ยน base image และเพิ่ม `apk upgrade` ✅ |
| K8s | เรียก api 6 ครั้งผ่าน Service | ได้คำตอบจาก api ครบทั้ง 2 pod ✅ |
| K8s | `scale` redis เป็น 0 | api เป็น `0/1` (readiness) แต่ไม่ restart และกลับมา `1/1` เองเมื่อ redis กลับมา ✅ |
| K8s | `id` / `touch` ใน container | uid ตรงตามที่ตั้ง และ root filesystem เขียนไม่ได้ ✅ |
| NetworkPolicy | pod คนนอก → api:3000, redis:6379 | `Connection refused` ✅ |
| NetworkPolicy | pod คนนอก → web:8080 และ web → api → redis | ผ่าน ✅ |
| Ingress | Host อื่นที่ไม่ตรงกับกฎ | `404` ✅ |
| TLS | ดูชื่อบน cert | `CN=lab01.mshome.net` (ก่อนตั้งค่าเป็น `TRAEFIK DEFAULT CERT`) ✅ |
| Redirect | `http://` | `301` → `https://` ✅ |
| Header | `/api/info` ผ่าน https | `xForwardedProto: "https"` และถ้าปลอม header ว่า `ftp` ก็ยังได้ `"https"` ✅ |

## ปัญหาที่เคยเจอ

| อาการ | สาเหตุ | แก้ |
|---|---|---|
| web `CrashLoopBackOff`: `mkdir() "/tmp/proxy_temp" failed (30: Read-only file system)` | `readOnlyRootFilesystem` แต่ nginx ต้องเขียนไฟล์ชั่วคราว | mount `emptyDir` ที่ `/tmp` |
| Trivy เจอ web image มีช่องโหว่ 27 ตัว | `nginxinc/nginx-unprivileged` ถูก ARCHIVED แล้ว | เปลี่ยนเป็น `nginx/nginx-unprivileged` + `apk upgrade` |
| GHCR `denied` ตอน push ครั้งแรก | push package ใหม่เป็นครั้งแรก | กด Re-run failed jobs |
| compose ได้ `502` หลัง api restart | nginx จำ IP ของ api ไว้ตั้งแต่เริ่ม | บน K8s ไม่เกิด เพราะ IP ของ Service ไม่เปลี่ยน |
| `services "traefik" not found` | ติดตั้ง k3s ด้วย `--disable traefik` | ลบ flag นี้ใน `k3s.service` แล้ว restart k3s |
| api เห็น `xForwardedProto: "http"` ทั้งที่เข้ามาทาง https | nginx ใช้ `$scheme` ซึ่งเขียนทับค่าที่ Traefik บอก | ใช้ `map $http_x_forwarded_proto` และถ้าว่างค่อยใช้ `$scheme` |
| ใส่ `- ports:` ใน NetworkPolicy | มี `-` เลยกลายเป็นกฎแยก (OR) ใครก็ต่อพอร์ตนั้นได้ | ใช้ `ports:` ในข้อเดียวกับ `- from:` (AND) |
