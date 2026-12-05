# منصة الشحن — Shipping Platform

منصة بوليصات شحن للباعة في السوشال ميديا والأسر المنتجة في السعودية.
تعمل مع **Torod** (إنشاء الشحنات والبوليصات) و **Moyasar** (الدفع، أساسي) و **Tap** (الدفع، بديل).

A shipping-waybill platform for Saudi social-media sellers and productive families.
Works with **Torod** (shipments & labels), **Moyasar** (payments, primary) and **Tap** (payments, backup).

> **وضع تجريبي افتراضياً** — كل شيء في هذه النسخة تجريبي (Torod Sandbox + مفاتيح اختبار).
> لا دفعات ولا شحنات حقيقية ما لم تغيّر `APP_MODE=live` وتدخل مفاتيح لايف بنفسك.

---

## المزايا | Features

- **محادثة واتساب منظمة** — أسئلة خطوة بخطوة مع تحقق: جوال سعودي `05xxxxxxxx`، عنوان وطني مختصر (4 أحرف + 4 أرقام)، مدينة/حي، وزن، COD أو مسبق.
- **نموذج ويب** — نفس التدفق من المتصفح (يعمل من الجوال).
- **قائمة شركات شحن مرتبة من الأرخص للأغلى** — سعر طرود (`rate`) + هامش المنصة + رسوم COD.
- **دفع مسبق عبر ميسر** (فاتورة، صفحة دفع مستضافة) **أو Tap** (شحنة دفع) — الشحن يتم **فقط بعد تأكيد الدفع**. طلبات COD تُشحن مباشرة.
- **إصدار البوليصة** — رقم تتبع + رابط PDF (`aws_label`) + رابط تتبع.
- **أدمن مخفي** — لا يوجد أي رابط للأدمن في الموقع العام. المسار المخفي `#/admin`، أول زيارة تنشئ كلمة مرور (PBKDF2)، جلسات 12 ساعة، تغيير كلمة المرور وتسجيل خروج. يدير: مفاتيح طرود/ميسر/Tap، إعدادات المنصة (هامش %، رسوم COD، شركات معطلة، الترتيب)، رصيد محفظة طرود، نظرة عامة على الطلبات والشحنات.

## البنية | Architecture

```
shipping-platform/
├── server/           # Express (Node 20+) — API + Torod/Moyasar/Tap clients
│   ├── index.js      # Entry point (PORT env, default 3000)
│   ├── app.js        # All routes: public API + Admin API + static serving
│   ├── db.js         # SQLite (better-sqlite3) — data/app.db
│   ├── torod.js      # Torod Merchant API client (multipart form-data)
│   ├── gateways.js   # Moyasar Invoices + Tap Charges
│   └── admin.js      # Admin auth (PBKDF2) + key/settings management
├── public/           # Static Arabic RTL frontend (works from a phone)
│   ├── index.html
│   └── app.js
├── .env.example      # Placeholders ONLY — no real keys
├── ecosystem.config.js  # PM2
├── nginx.conf.example   # Reverse proxy example
├── deploy.sh         # Idempotent Ubuntu 24.04 deploy script
└── README.md
```

قاعدة البيانات **SQLite ملف واحد** (`data/app.db`) — لا تحتاج خادم قواعد بيانات منفصل.
الجداول: `shipments`, `settings`, `admin_auth`, `admin_sessions`, `torod_config`, `moyasar_config`, `tap_config`, `payments`.

---

## المتطلبات | Prerequisites

- VPS بنظام **Ubuntu 24.04** (مثال: Hostinger KVM 1 يكفي للتجربة).
- مستخدم غير روت مع صلاحيات sudo — هنا `hesham`.
- دومين (اختياري للتجربة — يمكن استخدام IP السيرفر أولاً).
- حسابات تجريبية: **Torod Sandbox** (Client ID + Secret) و **Moyasar** (مفاتيح اختبار `pk_test_` / `sk_test_`). مفاتيح Tap اختيارية (بديل).

---

## النشر على GitHub | Push to GitHub

```bash
cd ~/workspace/shipping-platform-deploy
git init
git add .
git commit -m "Shipping platform v1.0 — Torod + Moyasar/Tap, test mode"
git branch -M main
git remote add origin https://github.com/<YOUR-USERNAME>/<YOUR-REPO>.git
git push -u origin main
```

> تأكد أن `.env` و `*.db` غير موجودة في المستودع — `.gitignore` يمنعها. لا ترفع أي مفاتيح حقيقية أبداً.

---

## النشر على السيرفر | Deploy to the VPS

### 1. الدخول للسيرفر — SSH as `hesham`

```bash
ssh hesham@<SERVER-IP>
```

### 2. جلب الكود

```bash
git clone https://github.com/<YOUR-USERNAME>/<YOUR-REPO>.git ~/shipping-platform
cd ~/shipping-platform
```

### 3. متغيرات البيئة — Environment variables

```bash
cp .env.example .env
nano .env
```

املأ القيم الخاصة بك فقط (أو اترك مفاتيح طرود/ميسر فارغة وأدخلها لاحقاً من الأدمن `#/admin`):

| المتغير | القيمة |
|---|---|
| `APP_MODE` | `test` (تجريبي) — لا تغيرها لـ `live` إلا عند الإطلاق الحقيقي |
| `TOROD_BASE_URL` | `https://demo.stage.torod.co/en/api/` (تجريبي) |
| `TOROD_CLIENT_ID` / `TOROD_CLIENT_SECRET` | من لوحة طرود Sandbox |
| `TOROD_WAREHOUSE` | كود المستودع، مثال `LMH19721c3e` |
| `MOYASAR_PUBLISHABLE_KEY` | `pk_test_...` |
| `MOYASAR_SECRET_KEY` | `sk_test_...` |
| `TAP_SECRET_KEY` | `sk_test_...` (اختياري) |
| `PORT` | `3000` |
| `DB_PATH` | `./data/app.db` |

### 4. التشغيل — Run deploy.sh

```bash
bash deploy.sh
```

السكربت يقوم بـ (الخطوات التي تحتاج sudo معلّمة بـ **[sudo]**):

1. **[sudo]** تحديث النظام وتثبيت `curl git build-essential python3 nginx certbot`
2. **[sudo]** تثبيت Node.js 20 (من NodeSource) إذا لم يكن موجوداً
3. **[sudo]** تثبيت PM2 عالمياً
4. تثبيت اعتماديات المشروع (`npm ci`)
5. تشغيل التطبيق بـ PM2 + `pm2 save`
6. **[sudo]** تثبيت PM2 في بدء التشغيل (`pm2 startup systemd`) حتى يعود التطبيق تلقائياً بعد إعادة تشغيل السيرفر

تحقق من التشغيل:

```bash
pm2 status
pm2 logs shipping-platform
curl http://127.0.0.1:3000/api/health
```

### 5. الدومين و HTTPS — Domain + HTTPS **[sudo]**

اربط الدومين بعنوان IP السيرفر (سجل A في لوحة الدومين)، ثم:

```bash
sudo bash deploy.sh --nginx yourdomain.com
```

هذا ينسخ `nginx.conf.example` إلى `/etc/nginx/sites-available/`، ويعيد تحميل nginx، ويصدر شهادة مجانية من Let's Encrypt عبر certbot.

> بدون دومين: الموقع يعمل على `http://<SERVER-IP>:3000` للتجربة فقط.

### 6. أول دخول للأدمن — First Admin login

1. افتح `https://yourdomain.com/#/admin` من جوالك أو المتصفح.
2. أول زيارة تطلب **إنشاء كلمة مرور الأدمن** — أنشئها واحفظها (لا توجد في الكود).
3. أدخل مفاتيح طرود وميسر من الأدمن (أو تأكد أنها محفوظة من `.env`).
4. اضبط الهامش ورسوم COD والشركات المعطلة.

### 7. التحديث لاحقاً — Updating

```bash
cd ~/shipping-platform
git pull
npm ci --omit=dev
pm2 restart shipping-platform
```

---

## تدفق العمل | How a shipment works

1. العميل يدخل البيانات (محادثة أو نموذج ويب) — مع تحقق فوري.
2. السيرفر ينشئ طلباً عند طرود: `POST /order/create` (حقول Postman المثبتة: `name`, `email`, `phone_number` بصيغة `966…`, `item_description`, `order_total`, `payment`, `weight`, `no_of_box`, `type=address_city`, `address`, `city_id`, `district_id`, `order_type=normal`, `reference_id` فريد).
3. قائمة الشركات: `POST /courier/partners` — السعر في حقل `rate` (وليس `price`) + `cod_fee` — مرتبة من الأرخص للأغلى بعد الهامش ورسوم COD.
4. الدفع المسبق: إنشاء فاتورة ميسر (`POST /v1/invoices` → `201` + رابط دفع) أو شحنة Tap — والتحقق من الدفع قبل الشحن.
5. الشحن: `POST /order/ship/process` — يرجع `tracking_id` + `aws_label` (PDF) + `tracking_url` — تُحفظ البوليصة في "شحناتي".

---

## استكشاف الأخطاء | Troubleshooting

| المشكلة | السبب المحتمل والحل |
|---|---|
| **Torod 401 — "Please provide a valid authorization token"** | التوكن منتهي أو Sandbox معطل للتطبيق في لوحة طرود. السيرفر يجدد التوكن تلقائياً عند 401. إذا استمر: تأكد من Client ID/Secret في الأدمن، وتأكد أن Sandbox مفعّل للتطبيق في حساب طرود. |
| **Torod 422 عند إنشاء الطلب** | حقول خاطئة. هذا المشروع يرسل حقول Postman المثبتة بالضبط. تأكد أن `phone_number` بصيغة `9665…`، و`city_id`/`district_id` أرقام صحيحة (الرياض 3، حي الأمل 1)، وأن `reference_id` فريد لكل طلب. |
| **Moyasar 403 — صفحة Cloudflare** | ميسر يحظر الطلبات التي تبدو كطلبات سيرفر عارية. هذا السيرفر يرسل كل طلبات ميسر بهيدر متصفح كروم (`User-Agent: Mozilla/5.0 ... Chrome/120`) + Basic Auth — وهذا ما ثبت نجاحه (201). إذا استمر الحظر من عنوان سيرفرك، استخدم **Tap** كبوابة بديلة (تصل من أي سيرفر بدون حظر)، أو اطلب من ميسر السماح لعنوان IP السيرفر. |
| **Moyasar 401** | المفتاح السري خاطئ أو غير مفعّل في حساب ميسر التجريبي — تحقق من لوحة ميسر أو أعد توليد مفاتيح الاختبار. |
| **قائمة الشركات فارغة** | طرود يرجع السعر في حقل `rate` — هذا المشروع يقرأ `rate` بالضبط. إذا كانت القائمة فارغة، تحقق أن الطلب غير مشحون أصلاً (طرود يرد 406 للطلبات المشحونة) وأن لا شركات معطلة في إعدادات الأدمن. |
| **الموقع لا يفتح بعد النشر** | `pm2 status` و `pm2 logs shipping-platform` — تأكد أن المنفذ 3000 يعمل، وأن nginx يعيد التوجيه، وأن الجدار الناري يسمح بـ 80/443 (`sudo ufw allow 'Nginx Full'`). |
| **PM2 لا يعود بعد إعادة التشغيل** | أعد تشغيل `sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u hesham --hp /home/hesham` ثم `pm2 save`. |

---

## خدمات تعتمد على Muse ولا يمكن نقلها للسيرفر

## Services that depend on Muse and CANNOT be moved to the VPS

النموذج الأصلي كان يعمل على منصة Muse المستضافة. هذه الحزمة المستقلة **تستبدل** تلك الخدمات بخادم Express + SQLite محلي، فلا شيء منها مطلوب بعد النشر:

| خدمة Muse | هل تُنقل؟ | البديل في هذه الحزمة |
|---|---|---|
| تشغيل النموذج المستضاف (Muse web runtime) | **لا** — خاصة بمنصة Muse | خادم Express على السيرفر (`server/index.js` + PM2) |
| قاعدة البيانات المدارة للنموذج | **لا** | ملف SQLite محلي (`data/app.db` عبر `server/db.js`) |
| إجراءات (Actions) النموذج الجاهزة | **لا** | مسارات API في `server/app.js` (`/api/orders`, `/api/couriers`, `/api/ship`, …) |
| لوحة الأدمن في النموذج | **لا** (كجزء من النموذج) | أدمن مخفي `#/admin` في هذه الحزمة، بنفس الوظائف |

**ما يبقى خارجياً ويعمل من السيرفر بدون مشكلة** (خدمات طرف ثالث، ليست من Muse):

- **Torod API** (Sandbox أو Live) — يعمل من أي سيرفر.
- **Moyasar API** — يعمل من السيرفر بشرط هيدرات المتصفح المذكورة أعلاه (وإلا فـ Tap بديل).
- **Tap API** — يعمل من أي سيرفر.

> ملاحظة: أي تعديل مستقبلي على المنصة يتم على الكود هنا (GitHub) ثم `git pull` + `pm2 restart` على السيرفر — وليس عبر أدوات Muse.

---

## الأمان | Security

- **لا مفاتيح ولا كلمات مرور في الكود أبداً.** كل الأسرار في `.env` (غير مرفوعة لـ Git) أو في الأدمن (تُحفظ في SQLite فقط، وتظهر مقنّعة).
- مفاتيح اللايف (`pk_live_` / `sk_live_`) **مرفوضة** بينما `APP_MODE=test`.
- الأدمن غير مربوط من أي صفحة عامة، ومحمي بكلمة مرور (PBKDF2) وجلسات 12 ساعة.
- عند الإطلاق الحقيقي: بدّل `APP_MODE=live` و `TOROD_BASE_URL` إلى `https://api.torod.co/en/api/`، وأدخل مفاتيح لايف جديدة (وليس المفاتيح التي ظهرت في أي محادثة أو صورة).

## الرخصة | License

MIT
