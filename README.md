# منصة الشحن — Shipping Platform

## النشر التلقائي على VPS

الرابط التجريبي: https://shipping.187.7.21.129.sslip.io

كل تحديث لفرع `main` يشغّل `.github/workflows/deploy.yml`: بناء Docker بالاعتماديات المثبتة في lockfile، فحص صياغة JavaScript، ثم اختبارات API على قاعدة مؤقتة بدون اتصال خارجي. طلبات الدمج تشغّل الفحوصات فقط. بعد نجاحها يتصل GitHub بحساب `shipping-deploy` ويرسل رقم الـ commit الذي اجتاز الفحص.

السيرفر يتحقق أن الـ commit ما زال رأس `main`، ويبنيه ويفحصه ثانية، ويأخذ نسخة احتياطية من SQLite (بما يشمل WAL) وملف `.env`. يجرب تهيئة قاعدة البيانات على نسخة منفصلة قبل تبديل التطبيق. بعد التشغيل يتأكد أن رابط HTTPS يعرض رقم الإصدار الجديد. عند فشل التشغيل يرجع لصورة التطبيق السابقة. عمليات النشر متسلسلة، والتحديث الذي تجاوزه تحديث أحدث لا يُنشر.

**البيانات والمفاتيح لا تُسحب من GitHub ولا تُستبدل أثناء النشر:**

- البيانات والمفاتيح الحالية: `/home/hesham/shipping-platform/data/app.db` و`/home/hesham/shipping-platform/.env`.
- النسخ الاحتياطية: `/var/lib/shipping-platform/backups/`، بصلاحيات مقيدة.
- نسخ الكود: `/var/lib/shipping-platform/releases/`؛ نسخة كل نشر منفصلة.
- الإصدار الحالي: `/var/lib/shipping-platform/current.env` و`deployed-revision`.
- إعداد التشغيل الثابت: `/etc/shipping-platform/compose.yaml` و`deploy.conf`.
- السكربت المثبت: `/usr/local/sbin/shipping-deploy`. لا يستبدله تحديث الكود تلقائياً.

الرجوع التلقائي يرجع **صورة التطبيق فقط** ويحتفظ بالبيانات الحالية؛ لا يسترجع قاعدة أقدم فيحذف معاملات جديدة. لذلك يجب أن تبقى تغييرات مخطط قاعدة البيانات متوافقة مع الإصدار السابق. توجد نسخة احتياطية قبل كل نشر لاسترجاع مدروس عند الحاجة.

أسرار GitHub Actions المطلوبة: `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`. مفتاح النشر مخصص لأمر `deploy <SHA>` فقط؛ لا يسمح بشل تفاعلي أو أنفاق SSH. مفاتيح طرود وميسر وTap تبقى على السيرفر ولا تدخل GitHub Actions. بصمة SSH مثبّتة للتحقق من هوية السيرفر.

للمتابعة: تبويب **Actions → Check and deploy**. يمكن استخدام **Run workflow** على `main` لإعادة المحاولة. إصلاحات إعداد الأدمن، وحفظ JSON، وخط حقول الجوال مضمنة في هذه النسخة.

إنشاء أول أدمن يحتاج `ADMIN_SETUP_TOKEN` الموجود في `.env`: يفتح المالك رابط `/#/admin?setup=VALUE` بشكل خاص ثم ينشئ كلمة مروره. بعد ذلك يكون الدخول عبر `/#/admin`. المنصة بوضع `test`؛ فحوصات النشر لا تنفذ دفعات أو شحنات حقيقية.

فحص التشغيل يدويًا (بصلاحيات إدارة Docker):

```bash
docker compose --env-file /var/lib/shipping-platform/current.env -f /etc/shipping-platform/compose.yaml ps
curl -fsS https://shipping.187.7.21.129.sslip.io/api/health
```

لمطوري النشر: اختبر الصورة محلياً بـ `docker build -t shipping-check .` ثم `bash ops/check-image.sh shipping-check "$PWD"`. ترقية سكربتات `ops/` المثبتة أو إعداد البروكسي تحتاج تحديثاً إداريًا منفصلًا بعد مراجعتها.

تعليمات PM2 التالية تخص التثبيت المستقل الأصلي. لا تشغّل `deploy.sh` على هذا السيرفر؛ Nginx وDocker موجودان لخدمات قائمة.

منصة بوليصات شحن للأفراد في السعودية. الدفع مسبق فقط — لا يوجد دفع عند الاستلام (COD).
تعمل مع **Torod** (إنشاء الشحنات والبوليصات) و **Moyasar** (الدفع، أساسي) و **Tap** (الدفع، بديل).

A shipping-waybill platform for individuals in Saudi Arabia. Prepaid only — no Cash on Delivery (COD).
Works with **Torod** (shipments & labels), **Moyasar** (payments, primary) and **Tap** (payments, backup).

> **وضع تجريبي افتراضياً** — كل شيء في هذه النسخة تجريبي (Torod Sandbox + مفاتيح اختبار).
> لا دفعات ولا شحنات حقيقية ما لم تغيّر `APP_MODE=live` وتدخل مفاتيح لايف بنفسك.

---

## المزايا | Features

- **الموقع محادثة أولاً (Chat-first)** — الصفحة الرئيسية محادثة بملء الشاشة بأسلوب واتساب: تضغط زر "أبغى شحنة" (أو تكتبها) والمحادثة تسألك خطوة بخطوة مع تحقق فوري (جوال سعودي `05xxxxxxxx`، عنوان، وزن، قيمة الطلب) برسائل خطأ عربية واضحة. بعد اكتمال البيانات تظهر قائمة شركات الشحن **داخل المحادثة** كأزرار مرتبة من الأرخص للأغلى — تضغط على الشركة. ثم خطوة الدفع **داخل المحادثة**: زر **Apple Pay** كبير أولاً، ثم الدفع بالبطاقة (مدى/فيزا/ماستركارد)، وTap كبديل. وبعد تأكيد الدفع فقط تُصدر البوليصة وتظهر **داخل المحادثة**: رقم التتبع + زر "عرض البوليصة" (PDF) + رابط التتبع.
- **إدخال العنوان بخيارين** — في المحادثة وفي النموذج، عند خطوة العنوان يظهر خياران واضحان:
  - **(أ) العنوان الوطني — يعبّي نفسه:** تكتب الرمز المختصر (4 أحرف + 4 أرقام، مثال `RBJA4250`)، والسيرفر يبحث عنه عند طرود (`GET /api/address/lookup`) ويعبّي المدينة والحي والعنوان تلقائياً، وتعرض للمستخدم **للتأكيد** قبل المتابعة. إذا كان الرمز غلط أو لم يرجع طرود أي بيانات، تظهر رسالة "العنوان الوطني غلط، تأكد من الرمز" مع خيار إعادة المحاولة أو التبديل للإدخال اليدوي.
  - **(ب) إدخال يدوي:** تعبّي المدينة والحي والعنوان بنفسك كاملة، بدون رمز مختصر (قوائم المدينة/الحي في النموذج تُحمّل من طرود عبر `/api/cities` و `/api/districts`).
- **نموذج ويب** — خيار ثانوي خلف زر صغير "أو عبّي النموذج" — نفس التدفق (شركات، دفع، بوليصة) لمن يفضل النموذج.
- **قائمة شركات شحن مرتبة من الأرخص للأغلى** — سعر طرود (`rate`) + هامش المنصة فقط.
- **دفع مسبق عبر ميسر** (فاتورة، صفحة دفع مستضافة) **أو Tap** (شحنة دفع) — الشحن يتم **فقط بعد تأكيد الدفع**، ولا يوجد شحن بدون دفع مؤكد.
- **Apple Pay** — زر Apple Pay أسود بارز أول خطوة الدفع (داخل المحادثة وفي النموذج). يعمل عبر صفحة دفع ميسر المستضافة: يظهر Apple Pay في صفحة ميسر **فقط إذا كان مفعّلاً في حساب التاجر في لوحة ميسر وتم توثيق الدومين لـ Apple Pay** (انظر قسم Apple Pay أدناه). إذا كان جهاز/متصفح المستخدم لا يدعم Apple Pay يظهر الزر معطّلاً مع ملاحظة، ويُعرض خيار البطاقة.
- **إصدار البوليصة** — رقم تتبع + رابط PDF (`aws_label`) + رابط تتبع — تظهر داخل المحادثة مباشرة بعد الدفع.
- **أدمن مخفي** — لا يوجد أي رابط للأدمن في الموقع العام. المسار المخفي `#/admin`، أول زيارة تنشئ كلمة مرور (PBKDF2)، جلسات 12 ساعة، تغيير كلمة المرور وتسجيل خروج. يدير: مفاتيح طرود/ميسر/Tap، إعدادات المنصة (هامش %، شركات معطلة، الترتيب)، رصيد محفظة طرود، نظرة عامة على الطلبات والشحنات.

## Apple Pay

زر Apple Pay في خطوة الدفع يعمل **عبر صفحة دفع ميسر المستضافة** — لا يوجد تكامل مباشر مع Apple Pay JS API في هذا الكود، ولا يوجد معرّف تاجر Apple Pay في الكود إطلاقاً (وهذا مقصود: معرّف التاجر وإعدادات Apple Pay تعيش في حساب ميسر، لا في المنصة).

**المتطلبات من جانب التاجر (لوحة ميسر):**
1. فعّل **Apple Pay** في حساب ميسر (لوحة تحكم ميسر ← طرق الدفع ← Apple Pay).
2. **وثّق الدومين** لـ Apple Pay: ميسر يطلب إضافة ملف توثيق آبل (`apple-developer-merchantid-domain-association`) على دومين موقعك، أو توثيقه عبر لوحة ميسر حسب تعليماتهم — بدون توثيق الدومين لن يظهر Apple Pay في صفحة الدفع حتى لو كان مفعّلاً.
3. في **الوضع التجريبي**: جرّب Apple Pay من **Safari** (آيفون/ماك) ببطاقات ميسر التجريبية — Apple Pay لا يعمل في متصفحات غير Safari، ولا على أجهزة بدون Apple Pay مضبوطة.

**سلوك الزر في المنصة:**
- الموقع يفحص `ApplePaySession.canMakePayments()` في متصفح المستخدم: إذا كان الجهاز/المتصفح لا يدعم Apple Pay أصلاً (مثلاً أندرويد أو كروم على ويندوز)، يظهر زر Apple Pay **معطّلاً** مع ملاحظة "Apple Pay غير متوفر على هذا الجهاز/المتصفح — استخدم البطاقة بالأسفل".
- إذا كان Apple Pay متاحاً على الجهاز، الزر مفعّل؛ عند الضغط عليه تُنشأ فاتورة ميسر وتُفتح صفحة الدفع، وهناك يختار المستخدم Apple Pay (تظهر فقط إذا تحققت متطلبات التاجر أعلاه).
- **القيود المعروفة:** لا نستطيع من الكود معرفة ما إذا كان Apple Pay مفعّلاً فعلاً في حساب ميسر أو ما إذا كان الدومين موثّقاً — هذا يظهر فقط عند تجربة الدفع الفعلية في صفحة ميسر. ولا نستخدم `ApplePaySession.canMakePaymentsWithActiveCard()` لأنه يحتاج معرّف التاجر، وهو خارج نطاق هذا الكود. إذا ضغط المستخدم Apple Pay ولم تظهر في صفحة ميسر، فالسبب إعدادات التاجر/الدومين في ميسر، وليس المنصة — وبديل البطاقة موجود دائماً.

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
├── scripts/          # Auto-deploy (no new dependencies)
│   ├── webhook.js       # GitHub webhook listener (HMAC-SHA256, port 3105)
│   └── deploy-auto.sh   # Deploy steps: pull → npm ci → check → restart → health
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
4. اضبط الهامش والشركات المعطلة.

### 7. التحديث لاحقاً — Updating (يدوي)

```bash
cd ~/shipping-platform
git pull
npm ci --omit=dev
pm2 restart shipping-platform
```

---

## طريقة بديلة لتركيبات PM2 فقط | Legacy webhook auto-deploy

هذه الطريقة غير مفعّلة على السيرفر الحالي. النشر الحالي يستخدم GitHub Actions وDocker كما هو موضح أول هذا الملف؛ لا تشغّل مستمع webhook أو PM2 إلى جانب مسار النشر الحالي.

بدل التحديث اليدوي أعلاه، كل push على فرع `main` في GitHub ينشر نفسه تلقائياً على السيرفر: مستمع صغير (`scripts/webhook.js`) يتحقق من توقيع GitHub (HMAC-SHA256)، ثم يشغّل `scripts/deploy-auto.sh` (سحب → تثبيت → فحص صياغة → إعادة تشغيل PM2 → فحص الصحة). **قاعدة البيانات والمفاتيح محفوظة دائماً**: السكربت لا يحذف ولا يستبدل `.env` أو `data/app.db` أبداً، ويلغي النشر إذا اختفى أي منهما بعد السحب.

### أ) أولاً: احفظ تعديلات السيرفر في GitHub

**قبل تفعيل النشر التلقائي**، أي تعديل عملته على السيرفر نفسه (مثلاً إصلاح في إعدادات الأدمن أو أي ملف عدّلته يدوياً على السيرفر) يجب حفظه في GitHub أولاً — وإلا فإن `git pull` سيفشل بسبب التعديلات المحلية، ولن ينشر أي تحديث جديد. من السيرفر:

```bash
cd ~/shipping-platform
git status            # شوف أي ملفات معدّلة
git add -A
git commit -m "Save server-side fixes (Admin settings, ...)"
git push
```

قاعدة ذهبية بعدها: **لا تعدّل الكود على السيرفر أبداً** — عدّل في GitHub (أو محلياً وادفع)، واترك النشر التلقائي يسحب التحديث.

### ب) إعداد سرّ الويبهوك

في `.env` على السيرفر (أنشئ سراً عشوائياً طويلاً، مثال: `openssl rand -hex 32`):

```bash
GITHUB_WEBHOOK_SECRET=<سر طويل عشوائي — نفس القيمة التي ستضعها في GitHub>
WEBHOOK_PORT=3105
```

> بدون `GITHUB_WEBHOOK_SECRET` يرفض المستمع التشغيل أصلاً — لا يقبل أي طلب غير موقّع.

### ج) تشغيل المستمع بـ PM2

```bash
cd ~/shipping-platform
pm2 start ecosystem.config.js   # يشغّل التطبيق + المستمع (shipping-webhook)
pm2 save                        # ليعودا تلقائياً بعد إعادة تشغيل السيرفر
pm2 status                      # يجب أن ترى shipping-platform و shipping-webhook
```

إذا كان التطبيق يعمل أصلاً وتريد إضافة المستمع فقط:

```bash
pm2 start scripts/webhook.js --name shipping-webhook
pm2 save
```

تحقق أن المستمع يستمع: `curl http://127.0.0.1:3105/` — يجب أن يرجع `{"ok":true,"service":"shipping-webhook"}`.

### د) إضافة الويبهوك في GitHub

في المستودع: **Settings → Webhooks → Add webhook**:

| الحقل | القيمة |
|---|---|
| Payload URL | `http://<SERVER-IP>:3105/webhook` (مثال: `http://187.7.21.129:3105/webhook`) |
| Content type | `application/json` |
| Secret | نفس `GITHUB_WEBHOOK_SECRET` في `.env` بالضبط |
| Which events | **Just the push event** |
| Active | ✅ مفعّل |

بعد الحفظ، GitHub يرسل حدث `ping` — إذا ظهر في السجلات "GitHub ping received" فالإعداد صحيح. بعدها أي push على `main` ينشر تلقائياً خلال ثوانٍ.

### هـ) فتح المنفذ في الجدار الناري

```bash
sudo ufw allow 3105/tcp
```

> المستمع يقبل فقط طلبات GitHub الموقّعة بالسر (HMAC-SHA256) وحدث push على `main` فقط — أي طلب آخر يرفض بـ 401/404. السر هو الحماية، فلا تشاركه أبداً.

### و) السجلات والتراجع

**السجلات:**

```bash
pm2 logs shipping-webhook        # طلبات GitHub + نتائج النشر
pm2 logs shipping-platform       # سجلات التطبيق بعد النشر
curl http://127.0.0.1:3000/api/health   # يجب أن يرجع ok
```

**التراجع عن نشر خاطئ** — أي طريقة تعيد الكود القديم، ثم push (فينشر تلقائياً) أو إعادة تشغيل يدوية:

```bash
# الطريقة 1 (المفضلة): إلغاء آخر commit من GitHub نفسه، ثم push — النشر التلقائي يسحب الإلغاء
git revert HEAD
git push

# الطريقة 2 (على السيرفر مباشرة): الرجوع لآخر commit سليم ثم إعادة تشغيل
cd ~/shipping-platform
git log --oneline -5            # انسخ رقم الـ commit السليم
git reset --hard <COMMIT>
pm2 restart shipping-platform
```

> بعد التراجع اليدوي بالطريقة 2، لا تنسَ أن `git push` التالي من مكان آخر سيعيد نشر النسخة الخاطئة — ألغِها من GitHub بالطريقة 1 أيضاً.

---

## تدفق العمل | How a shipment works

1. العميل يفتح الموقع فيجد **المحادثة** مباشرة (الصفحة الرئيسية) — يضغط "أبغى شحنة" أو يكتبها، والمحادثة تسأله خطوة بخطوة مع تحقق فوري (جوال، وصف، قيمة، وزن). أو يضغط "أو عبّي النموذج" لاستخدام النموذج الكلاسيكي.
2. **إدخال العنوان بخيارين** (محادثة ونموذج): **(أ)** العنوان الوطني — يكتب الرمز المختصر فيُبحث عنه عند طرود وتُعبّى المدينة والحي والعنوان تلقائياً وتعرض **للتأكيد**؛ الرمز الغلط يظهر "العنوان الوطني غلط، تأكد من الرمز" مع إعادة المحاولة أو التبديل لليدوي. **(ب)** يدوي — المدينة والحي والعنوان كاملة باليد، بدون رمز. انظر قسم "البحث عن العنوان الوطني" أدناه.
3. السيرفر ينشئ طلباً عند طرود: `POST /order/create` (حقول Postman المثبتة: `name`, `email`, `phone_number` بصيغة `966…`, `item_description`, `order_total`, `payment`, `weight`, `no_of_box`, `type=address_city`, `address`, `city_id`, `district_id`, `order_type=normal`, `reference_id` فريد).
3. قائمة الشركات: `POST /courier/partners` — السعر في حقل `rate` (وليس `price`) — تظهر **داخل المحادثة** كأزرار مرتبة من الأرخص للأغلى بعد الهامش فقط، والعميل يضغط على الشركة.
4. الدفع المسبق **داخل المحادثة**: زر Apple Pay أولاً (عبر صفحة ميسر المستضافة — انظر قسم Apple Pay)، ثم الدفع بالبطاقة (مدى/فيزا/ماستركارد)، أو Tap كبديل. إنشاء فاتورة ميسر (`POST /v1/invoices` → `201` + رابط دفع) أو شحنة Tap — والتحقق من الدفع قبل الشحن. لا شحن بدون دفع مؤكد.
5. الشحن: `POST /order/ship/process` — يرجع `tracking_id` + `aws_label` (PDF) + `tracking_url` — وتظهر البوليصة **داخل المحادثة**: رقم التتبع + زر "عرض البوليصة" + رابط التتبع، وتُحفظ في "شحناتي".

---

## البحث عن العنوان الوطني | National Address lookup

النقطة `GET /api/address/lookup?shortAddress=RBJA4250` في السيرفر تبحث عن الرمز المختصر عند طرود وتعيد `{ cityId, cityName, districtId, districtName, address, zipCode }` — وتستخدمها الواجهة لتعبئة الحقول تلقائياً.

**أي نقطة (endpoint) في طرود؟** — بصراحة، المسار الدقيق لنقطة "Get Address Details" في Torod Merchant API **غير منشور علناً بشكل قابل للتحقق**: مجموعة Postman العامة لا تعرض مساراتها إلا بمفتاح Postman API، والبحث في توثيق طرود العام لم يؤكد المسار. وما وجدناه موثقاً هو أن خدمة حلّ الرمز المختصر لدى طرود هي خدمة منفصلة (SA Commerce Pro على `api.ext.torod.co` — تحتاج site key ورصيداً) وليست جزءاً من Merchant API. لذلك نفذنا البحث **بتجربة مسارات مرشحة بالترتيب** في `server/torod.js` (`ADDRESS_LOOKUP_CANDIDATES`):
1. `GET get-address-details?short_address=<code>`
2. `GET address/details?short_address=<code>`
3. `POST address/details` (نموذج multipart، حقل `short_address`)
4. `GET get-all/addresses?short_address=<code>`

أول مسار يرجع بيانات عنوان صالحة يُستخدم؛ وإذا لم يرجع أي منها بيانات (أو رجع 404/422)، يعيد السيرفر 404 برسالة "العنوان الوطني غلط، تأكد من الرمز" والواجهة تعرض خيار إعادة المحاولة أو الإدخال اليدوي — فلا يتعطل التدفق أبداً. الرد يُطبَّع بمرونة (حقول `city_id`/`city_name`/`district_id`/`district_name`/`address`/`zip_code` أو مرادفاتها، والبيانات ككائن أو كأول عنصر في مصفوفة)، وإذا جاءت الأسماء بدون معرّفات رقمية تُحلّ عبر `get-all/cities` و `get-all/districts`. **إذا أكّدت طرود مساراً رسمياً مختلفاً، ضعه في بداية `ADDRESS_LOOKUP_CANDIDATES` — كل شيء آخر يبقى كما هو.** ملاحظة: البحث يحتاج مفاتيح طرود مضبوطة في الأدمن؛ وبدونها تظهر رسالة المفاتيح بدل رسالة الرمز الغلط.

**الإدخال اليدوي:** المدينة والحي والعنوان تُعبّى باليد كاملة بدون رمز؛ قوائم المدينة/الحي في النموذج تُحمّل من طرود، وفي المحادثة تُحلّ أسماء المدينة/الحي المكتوبة إلى معرّفات طرود عبر `/api/cities` و `/api/districts` عند الإمكان، وإلا تُستخدم القيم الافتراضية الرياض/الأمل (3/1) — دعم المدن الأخرى الكامل مهمة لاحقة.

---

## استكشاف الأخطاء | Troubleshooting

| المشكلة | السبب المحتمل والحل |
|---|---|
| **Torod 401 — "Please provide a valid authorization token"** | التوكن منتهي أو Sandbox معطل للتطبيق في لوحة طرود. السيرفر يجدد التوكن تلقائياً عند 401. إذا استمر: تأكد من Client ID/Secret في الأدمن، وتأكد أن Sandbox مفعّل للتطبيق في حساب طرود. |
| **Torod 422 عند إنشاء الطلب** | حقول خاطئة. هذا المشروع يرسل حقول Postman المثبتة بالضبط. تأكد أن `phone_number` بصيغة `9665…`، و`city_id`/`district_id` أرقام صحيحة (الرياض 3، حي الأمل 1)، وأن `reference_id` فريد لكل طلب. |
| **Moyasar 403 — صفحة Cloudflare** | ميسر يحظر الطلبات التي تبدو كطلبات سيرفر عارية. هذا السيرفر يرسل كل طلبات ميسر بهيدر متصفح كروم (`User-Agent: Mozilla/5.0 ... Chrome/120`) + Basic Auth — وهذا ما ثبت نجاحه (201). إذا استمر الحظر من عنوان سيرفرك، استخدم **Tap** كبوابة بديلة (تصل من أي سيرفر بدون حظر)، أو اطلب من ميسر السماح لعنوان IP السيرفر. |
| **Moyasar 401** | المفتاح السري خاطئ أو غير مفعّل في حساب ميسر التجريبي — تحقق من لوحة ميسر أو أعد توليد مفاتيح الاختبار. |
| **زر Apple Pay معطّل** | جهاز/متصفح المستخدم لا يدعم Apple Pay (مثلاً أندرويد أو كروم) — هذا متوقع، والبديل البطاقة موجود. جرّب من Safari على آيفون/ماك. |
| **Apple Pay لا يظهر في صفحة ميسر** | Apple Pay غير مفعّل في حساب التاجر في لوحة ميسر، أو الدومين غير موثّق لـ Apple Pay — راجع قسم Apple Pay أعلاه. المنصة لا تستطيع التحقق من هذا من الكود. |
| **"العنوان الوطني غلط، تأكد من الرمز"** | الرمز المختصر غير صحيح، أو طرود لم يرجع بيانات له، أو مسار البحث في `ADDRESS_LOOKUP_CANDIDATES` لا يطابق نقطة طرود الفعلية (انظر قسم "البحث عن العنوان الوطني" أعلاه). جرّب الرمز مرة ثانية، أو بدّل للإدخال اليدوي — التدفق لا يتعطل. إذا ظهرت رسالة مفاتيح طرود بدلها، أدخل مفاتيح Sandbox في الأدمن أولاً. |
| **قائمة الشركات فارغة** | طرود يرجع السعر في حقل `rate` — هذا المشروع يقرأ `rate` بالضبط. إذا كانت القائمة فارغة، تحقق أن الطلب غير مشحون أصلاً (طرود يرد 406 للطلبات المشحونة) وأن لا شركات معطلة في إعدادات الأدمن. |
| **النشر التلقائي لا يعمل — لا يصل أي push** | تحقق بالترتيب: (1) `pm2 status` — هل `shipping-webhook` يعمل؟ (2) `curl http://127.0.0.1:3105/` يرجع ok؟ (3) هل المنفذ مفتوح `sudo ufw status` (3105/tcp)؟ (4) في GitHub → Settings → Webhooks → آخر توصيل (Recent Deliveries) — هل وصل الطلب؟ إذا كان يرد 401 فالسر في GitHub لا يطابق `GITHUB_WEBHOOK_SECRET` في `.env` — طابقهما وأعد تشغيل المستمع `pm2 restart shipping-webhook`. |
| **النشر التلقائي يفشل عند `git pull`** | السيرفر فيه تعديلات محلية غير محفوظة — `git pull --ff-only` يرفض الدمج. احفظها أولاً: `git add -A && git commit -m "..." && git push` من السيرفر (انظر قسم "النشر التلقائي" — أ)، ثم ادفع تحديثاً جديداً من GitHub. |
| **النشر التلقائي ألغى نفسه — `.env` أو `data/app.db` مفقود** | حارس الحماية أوقف النشر عمداً حتى لا تُفقد المفاتيح/البيانات. تأكد أن الملفين موجودان (`ls -l .env data/app.db`) — إذا حُذفا بالخطأ، أعد إنشاء `.env` من `.env.example` وأدخل المفاتيح من الأدمن، وتُبنى `data/app.db` تلقائياً عند تشغيل التطبيق. |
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

> ملاحظة: أي تعديل مستقبلي على المنصة يتم على الكود هنا (GitHub) ثم `git pull` + `pm2 restart` على السيرفر — وليس عبر أدوات Muse. أو فعّل **النشر التلقائي** (قسم "النشر التلقائي" أعلاه) فينشر كل push على `main` نفسه تلقائياً.

---

## الأمان | Security

- **لا مفاتيح ولا كلمات مرور في الكود أبداً.** كل الأسرار في `.env` (غير مرفوعة لـ Git) أو في الأدمن (تُحفظ في SQLite فقط، وتظهر مقنّعة).
- مفاتيح اللايف (`pk_live_` / `sk_live_`) **مرفوضة** بينما `APP_MODE=test`.
- الأدمن غير مربوط من أي صفحة عامة، ومحمي بكلمة مرور (PBKDF2) وجلسات 12 ساعة.
- عند الإطلاق الحقيقي: بدّل `APP_MODE=live` و `TOROD_BASE_URL` إلى `https://api.torod.co/en/api/`، وأدخل مفاتيح لايف جديدة (وليس المفاتيح التي ظهرت في أي محادثة أو صورة).

## الرخصة | License

MIT
