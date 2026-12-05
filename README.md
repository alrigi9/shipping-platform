# منصة الشحن للأفراد

كل شحنة لها مرسل وعنوان استلام مستقلان عن المستلم. يجمع النموذج والمحادثة بيانات الطرفين، وينشئ الخادم عنوان استلام خاصًا في طرود، ويربطه بالطلب عند حساب الأسعار وإصدار البوليصة. لا يوجد مستودع افتراضي أو مدينة/حي بديلان عند فشل البيانات.

## بداية تجربة العميل

يفتح الموقع مباشرة على نموذج «إنشاء شحنة جديدة» دون صفحة ترحيبية أو زر دخول إضافي؛ الرابط الأساسي و`#/` و`#/new` تعرض النموذج. أُزيلت أزرار «طلباتي» و«متابعة طلباتي» من الهيدر والرئيسية؛ تبقى صفحة نتيجة الطلب لإكمال الدفع ومعالجة المحاولة الحالية. المحادثة تُفتح من أيقونة عائمة كنافذة صغيرة فوق الصفحة، مع زر إغلاق × وإغلاق عبر Escape أو الضغط خارجها. تبقى بيانات النموذج وموضع التمرير والمحادثة محفوظة أثناء الفتح والإغلاق. تختفي الأيقونة أثناء فتح النافذة وفي الأدمن، ولا تُفتح لوحة المفاتيح تلقائيًا. روابط `#/new` و`#/orders` و`#/chat` تدعم الرجوع وإعادة التحميل، والرجوع من الدفع يفتح متابعة الطلبات.

## شركات الشحن المعتمدة

تظهر للعميل أربع شركات فقط: SMSA وRedBox وAramex وJ&T. تُصفّى القائمة في الخادم عند إرجاعها (`POST /api/couriers` في `server/checkout.js`)، فتشمل المحادثة والنموذج معًا، وتُطابق الأسماء دون حساسية لحالة الأحرف (يشمل الاسم العربي). المطابقة حرفية لـ`J&T` حتى لا تدخل شركة `J&D` المختلفة أبدًا. إعداد تعطيل الشركات في الأدمن وقواعد التسعير لكل شركة ما زالا يعملان فوق القائمة المسموحة. إذا لم ترجع طرود أي شركة معتمدة للعنوان، يرجع الخادم خطأً عربيًا واضحًا بدل قائمة فارغة.

## حالة الإطلاق

هذه نسخة تجهيز للإطلاق، وليست شهادة جاهزية للإنتاج. تبقى بيئة الخادم الحالية كما هي حتى اكتمال إعداد المزودين. لا يكفي إخفاء عبارة «تجريبي» لتفعيل المدفوعات أو الشحن الحقيقي.

- يجب اختبار Create Address ثم Create Order ثم Courier Partners ثم Ship مع طرود، باستخدام حسابك أولًا في بيئة الاختبار.
- يجب التحقق من مفاتيح ميسر، وتجربة نجاح وفشل الدفع والعودة إلى الموقع، وتفعيل Apple Pay والدومين من حساب المزود إن رغبت به.
- الإنتاج يتطلب موافقة طرود على نشر التطبيق ومفاتيح الإنتاج، و`APP_MODE=live` مع `TOROD_BASE_URL=https://torod.co/en/api/` ومفاتيح دفع live.
- ألغِ قواعد الإصدار التلقائي في حساب الشحن قبل الربط: إنشاء الطلب لدى المزود يجب أن يبقى مسودة حتى يؤكد النظام الدفع. إذا أرجع المزود تتبعًا قبل الدفع، يحجز النظام الطلب للمراجعة.
- استرداد ميسر الجزئي/الكامل متاح للأدمن، ويحتاج إلغاء الشحنة لدى الناقل إلى تأكيد مستقل؛ لا يعني استرداد المال أن الشحنة أُلغيت.
- ملكية شحنات الزائر مرتبطة بملف ارتباط آمن في متصفحه، وليست حساب مستخدم يمكن الدخول إليه من جهاز آخر. حذف ملف الارتباط يفقد الوصول الذاتي إلى الشحنات السابقة؛ استعادة الوصول عبر رقم جوال/OTP ما زالت تحتاج تنفيذًا.

## إدخال العناوين

العنوان المختصر والبحث التلقائي غير متاحين حاليًا. في النموذج يختار العميل المدينة والحي من قوائم المزود ويكتب عنوان الشارع والمبنى؛ وفي المحادثة تُطلب بيانات العنوان مباشرة وتُطابق أسماء المدينة والحي مع القوائم. مسار البحث القديم يرجع `410` دون الاتصال بمزود خارجي، لخدمة الصفحات القديمة برسالة واضحة.

جوال الطرفين يظهر بمفتاح سعودي ثابت `+966`، ويُدخل العميل ٩ أرقام تبدأ بـ5 بلوحة أرقام. تُحوّل الأرقام العربية عند الإدخال ويُنظّف اللصق. يتحقق الخادم من الرقم أيضًا، ويقبل صيغة `05` القديمة للتوافق. الدفع المسبق ثابت في الكود ولا يُطلب اختياره في النموذج أو المحادثة؛ يرفض الخادم طرق الدفع الأخرى.

## قوائم المدن والأحياء

تُجلب القوائم من طرود عبر `GET get-all/regions?country_id=1` ثم `GET get-all/cities?region_id=...&page=...` و`GET get-all/districts?cities_id=...&page=...`. تُجمع جميع الصفحات وتُحفظ في ذاكرة الخادم ساعة. في التحميل الأول الطويل يعيد الخادم `202` ويواصل المتصفح الانتظار بطلبات قصيرة حتى تكتمل القائمة، لتجنب مهلة البروكسي. المدن قابلة للبحث بالعربية والإنجليزية؛ لا يُقبل نص غير مختار من النتائج، ويُمسح الحي عند تغيير المدينة. حقول النموذج توضح التحميل والفشل مع إعادة المحاولة؛ لا تُضاف مدن أو معرفات افتراضية.

## رقم الطلب

أرقام الطلبات الجديدة تبدأ بـ `sh` ثم عشرة أرقام إنجليزية: `sh0000000001`، `sh0000000002`، وهكذا. يحجز SQLite الرقم ذريًا قبل إرسال إنشاء الطلب، وهو رقم الطلب الداخلي ورقم العرض للعميل والأدمن. أما طرود فيُرسل إليها التسلسل الرقمي فقط (العشرة أرقام بدون `sh`) في `order_id` و`reference_id`، لأن طرود تشترط مرجعًا رقميًا. يُحتفظ بمعرف الطلب الذي يعيده المزود لطلبات التسعير والشحن الداخلية، وتُطابَق المتابعة بالمرجع الرقمي نفسه.

العداد محفوظ في جدول `order_numbers` ويستمر بعد إعادة التشغيل والنشر. لا تُعاد الأرقام المحجوزة للمحاولات الفاشلة أو المبهمة إلى الاستخدام، لذلك قد توجد فجوات، لكن لا يتكرر رقم داخل هذه القاعدة. لا يُعاد ترقيم الطلبات السابقة. يتوقف إصدار أرقام جديدة عند استنفاد عشرة أرقام بدل زيادة طول الرقم أو الالتفاف إلى البداية.

## محفظة الشحن وحدود استقبال الطلبات

تظهر محفظة طرود أعلى الأدمن، وتُحدّث عند الدخول وكل دقيقة أثناء فتح الأدمن، مع زر تحديث، ووضع البيئة، ووقت آخر تحقق. تعرض الرصيد لدى المزود، والحجز الداخلي، والمتاح بعد الحجز. القراءة الفاشلة لا تظهر كرصيد صفر أو كرصيد مؤكد قديم. الرصيد لا يظهر للعميل.

- يمنع الخادم إنشاء طلب جديد أو إعادة محاولة تجهيزه إذا كان المتاح أقل من **30 ريال**، أو تعذر التحقق من المحفظة. الطلب الموجود بنفس معرف المحاولة لا يُنشأ مجددًا.
- تظهر الشركات التي تتجاوز تكلفتها المتاح غير قابلة للاختيار. يعيد الخادم فحص التكلفة والرصيد قبل فتح الدفع؛ الحجز يُحسب من **تكلفة المزود** وليس سعر البيع أو ربح المنصة.
- `wallet_holds` حجوزات سعة محلية بالهللات، وليست خصمًا/حجزًا لدى طرود. قفل SQLite عام ينسّق الحجوزات بين الطلبات والعمليات. تبقى الحجوزات بعد إعادة التشغيل والنشر، وتشمل الالتزامات المفتوحة القديمة ذات عرض مختار.
- لا يُحرر حجز بمجرد مرور الوقت أو فشل محاولة بطاقة. يلزم تأكيد انتهاء/إلغاء الفاتورة وعدم وجود دفع ناجح أو معلّق، أو رفض مؤكد لإنشاء الفاتورة، أو استرداد كامل قبل الإصدار. النتائج الغامضة تبقى محجوزة وتُراجع عبر مسار متابعة الطلب الحالي.
- يُفحص الرصيد مجددًا قبل الإصدار، مع استبعاد حجز الطلب نفسه من حجوزات الآخرين. الطلب المدفوع لا يُحجب بسبب حد 30 ريال إذا كانت تكلفة إصداره مغطاة. نقص التغطية يُبقيه محفوظًا بحالة `funding_wait` دون دفع جديد؛ عامل المتابعة يعيد المحاولة بعد توفر الرصيد. زيادة سعر الناقل تبقى خاضعة لموافقة الإدارة الموجودة.
- عند إصدار شحنة، لا يصبح حجزها متاحًا للآخرين لمجرد نجاح الرد: ينتظر انخفاض رصيد المزود بما يؤكد الخصم. التأخر أو غموض الخصم يبقي الحجز احترازيًا، ويظهر ضمن المبلغ المحجوز في الأدمن. عند شحن المحفظة بالتزامن مع خصم متأخر قد يلزم مراجعة كشف المزود لتفسير الحجز المتبقي؛ لا يوجد تحرير آلي بناءً على مهلة فقط.

هذه الحماية تمنع استخدام الرصيد نفسه داخل المنصة؛ لا تمنع إنفاقه من لوحة طرود أو تكامل آخر، ولا تضمن ثبات أسعار الناقل أو نجاح جميع خدماته. لذلك التحقق النهائي ومسار معالجة الطلب المدفوع ضروريان. [توثيق طرود للبيئتين والخصم عند الإصدار](https://help.torod.co/en/support/solutions/articles/10000024579-move-your-integration-from-sandbox-to-production)، و[كشف معاملات المحفظة](https://help.torod.co/en/support/solutions/articles/10000017386-statements).

## حماية الطلب والدفع

الخادم يحفظ تفاصيل الطرفين وعنوان الاستلام والأسعار المعتمدة في جدول `customer_orders`. سعر الدفع مشتق من عرض شركة الشحن والهامش المحفوظين في الخادم؛ مبلغ يرسله المتصفح لا يحدد السعر. التحقق قبل الشحن يشمل الدفعة، والطلب، والبوابة، والمبلغ، والعملة، وشركة الشحن. انتقال ذري في SQLite يمنع إصدار بوليصتين عند تكرار الطلب أو وصول طلبين متزامنين.

عند غموض رد المزود بعد إنشاء دفع أو إرسال شحنة، يبقى الطلب في `payment_creating` أو `shipping_unknown` حتى تتم مراجعة المزود. لا تعِد الحالة يدويًا إلى بداية العملية دون التحقق؛ قد يكون المزود نفذها فعلًا.

قائمة «شحناتي» تعرض شحنات جلسة العميل فقط. البيانات القديمة لا تُنسب تلقائيًا لأي زائر. ملكية الجلسة توكن عشوائي 256-بت يولّده الخادم ويُحفظ في ملف ارتباط httpOnly؛ لا يُشتق من الجوال أو أي قيمة قابلة للتخمين، فلا يرى الزائر شحنات غيره حتى برابط مصطنع. قائمة الأدمن الكاملة للشحنات تتطلب جلسة أدمن صالحة. تُعرض النصوص دون تنفيذ HTML، وروابط الدفع تقبل HTTPS. ملفات البوليصة تُحمّل عبر مسار محمي على نطاق المنصة، مع منع الوجهات الداخلية وإعادة التوجيه إليها.

## الأدمن والأسرار

تعرض صفحة الربط حالة الحفظ وآخر ٤ خانات فقط لكل من Client ID وClient Secret في طرود ومفتاحي ميسر. لا تُرسل القيم الكاملة من واجهات القراءة، وتبقى حقول التغيير فارغة حتى لا تُحفظ الأحرف المخفية بدل المفتاح. هذا إخفاء في العرض، ولا يعني تشفيرًا جديدًا لتخزين المفاتيح.

الإعداد الأول من `/#/admin` يتطلب رمز تهيئة خاصًا بالخادم، ثم يُغلق بعد إنشاء الحساب. كلمات المرور الجديدة لا تقل عن 15 حرفًا. المفاتيح تظهر مقنّعة؛ تشفّر حقولها في SQLite عند تفعيل ترحيل التخزين الآمن، بمفتاح منفصل مركب للقراءة فقط. قاعدة SQLite ككل ليست مشفرة. متغيرات البيئة تبقى في ملف محمي، ولا تُرفع `.env` أو البيانات أو المفاتيح إلى Git.

تغيير كلمة مرور الأدمن يلغي الجلسات السابقة. محاولات الدخول محدودة، وتجزئة كلمات المرور غير متزامنة. الحد الأدنى الجديد 15 حرفًا، والجلسات في Cookie محمية مع دعم تطبيق تحقق إضافي.

## أقسام الإدارة والتسعير

القائمة الجانبية تعرض الشحنات، وربط طرود، وربط ميسر. تقرير الشحنات يعرض بيانات الطرفين، الناقل، التكلفة، البيع، شبكة الدفع، النسبة والمبلغ الثابت، رسوم الدفع، والربح التقديري. يجمع التقرير الأرقام المعروفة فقط ويبيّن عدد الشحنات التي لا تتوفر بيانات ربحها؛ الشحنات التاريخية لا تُنسب إليها تكاليف مخمّنة.

من ربط طرود يمكن جلب قائمة الناقلين، ثم استعلام الأسعار بحسب عنوان استلام مسجل ومدينة الوصول والوزن وقيمة المحتويات وعدد الصناديق دون إنشاء شحنة. لكل ناقل قاعدة: زيادة بنسبة، زيادة بمبلغ، أو سعر بيع ثابت، مع إمكانية تعطيله. عنوان هذا الاستعلام لا يحل محل بيانات مرسل العميل. إعدادات تعطيل الشركات السابقة تستمر بمطابقة اسم المزود أو الاسم العربي.

رسوم مدى وفيزا وماستركارد مستقلة: نسبة من سعر البيع + مبلغ ثابت، وخيار شمول ضريبة الخدمة أو إضافتها. لا توجد أسعار عقد مفترضة. تُحفظ سياسة الرسوم مع عرض السعر، ولا تعيد تعديلات الأدمن حساب شحنة سابقة. يستخدم التقرير تقدير الرسوم من ميسر عندما يتوفر، وإلا سياسة الشبكة المحفوظة؛ عدم معرفة الشبكة أو الرسوم يعني ربحًا غير معروف. هذه ليست محاسبة تسوية نهائية، ولا تشمل المصروفات الأخرى؛ تُخصم الاستردادات المؤكدة للتحصيل المرتبط بالشحنة من صافي البيع والربح.

لا تظهر هوية طرود أو روابطها في واجهة العميل. محتوى PDF الرسمي لا يُعدّل حفاظًا على الباركود وصحة الشحنة؛ تنزيل العميل محجوب حتى يؤكد الأدمن في ربط طرود أنه عاين نموذجًا خاليًا من اسم وشعار طرود. يستطيع الأدمن تنزيل النموذج من جدول الشحنات. إذا ظهر الشعار، يلزم توفير بوليصة بلا هوية الوسيط من المزود قبل تفعيل هذا الخيار.

## دورة الطلب والدفع والشحنة

«طلباتي وشحناتي» يعرض الطلبات المكتملة وغير المكتملة للعميل نفسه. «جميع الطلبات ومحاولات الدفع» في الأدمن يعرض التفاصيل والبحث بالطلب أو الفاتورة أو عملية ميسر أو التتبع. التفاصيل تضم بيانات الطرفين والمحتويات، رقم الطلب المحلي، مرجع المزود للأدمن فقط، رقم فاتورة ميسر، كل رقم عملية دفع مستقل، مرجع البنك، رقم الشحنة المحلي، رقم شحنة الناقل عندما يوفره، التتبع، سجل الأحداث المؤرخ، ومحاولات الاسترداد. لا يُخزّن رقم البطاقة أو رمزها أو توكنها.

| الحالة | المعالجة |
| --- | --- |
| إدخال غير صالح | لا تُرسل عملية إنشاء للمزود. |
| نقر إنشاء مرتين أو إعادة إرسال بعد انقطاع | `Idempotency-Key` مرتبط بالعميل والبيانات يعيد نفس الطلب؛ تغيير البيانات مع المفتاح نفسه مرفوض. |
| رفض تجهيز الطلب قطعيًا | تبقى مسودة فاشلة برقمها، ويمكن إعادة تجهيزها بنفس الرقم. |
| انتهاء مهلة تجهيز الطلب | لا تكرار أعمى؛ يبحث النظام عن مرجع الطلب قبل استعادته. عدم العثور ليس إثباتًا على فشل الإنشاء. |
| رفض البطاقة مع فاتورة ما زالت مفتوحة | تُحفظ عملية الفشل؛ إعادة الدفع عبر الفاتورة نفسها، دون شحنة. |
| فاتورة فاشلة | عند طلب محاولة جديدة، تُلغى الفاتورة القديمة ويُتحقق من إغلاقها أولًا. |
| فاتورة منتهية أو ملغاة | يستطيع العميل طلب فاتورة جديدة لنفس الطلب صراحة؛ لا دفعة ناجحة أو معلقة سابقة. إعادة إرسال التجديد لا تنشئ فاتورتين. |
| تحقق 3DS أو مبلغ محجوز | حالة انتظار/مراجعة؛ الحجز وحده لا يصدر شحنة. |
| مبلغ أو عملة أو عملية غير مطابقة / تحصيل جزئي | يمنع الإصدار وتظهر حالة المراجعة. |
| دفع كامل مؤكد | تنتقل الحالة إلى مدفوع، ثم إصدار الشحنة عبر المتابعة أو الإشعار أو العامل الدوري. |
| ضغط الدفع بعد نجاحه | متابعة الطلب السابق وإصداره؛ لا فاتورة جديدة. |
| رغبة في شحنة أخرى | زر صريح ينشئ طلبًا مستقلًا بنفس البيانات ورقمًا ودفعًا جديدين، بعد التأكيد. |
| دفعان ناجحان أو دفع متأخر لفاتورة قديمة | مراجعة مالية للمبالغ الزائدة؛ لا شحنة إضافية تلقائية. |
| رفض إصدار الشحنة بعد التحصيل | يبقى الطلب مدفوعًا؛ يمكن إعادة الإصدار دون دفع جديد، أو طلب الاسترداد. |
| انقطاع بعد إرسال الإصدار | يبحث عن التتبع لدى المزود ويستعيده؛ لا يعيد إصدار بوليصة غير محسومة. |
| تغير التكلفة بعد الدفع | يعيد التحقق من السعر؛ زيادة التكلفة تتطلب قبول الأدمن للمبلغ الحالي أو الاسترداد، دون خصم إضافي من العميل. |
| شركة لم تعد متاحة | طلب مدفوع متعثر؛ إعادة التحقق أو الاسترداد، دون اختيار ناقل آخر صامتًا. |
| إلغاء غير مدفوع | إغلاق الفاتورة والتحقق منه قبل اعتبار الطلب ملغى. |
| إلغاء أثناء عملية معلقة أو بعد الدفع | يحفظ نية الإلغاء، ويمنع إصدارًا جديدًا، ويتابع الإلغاء/الاسترداد دون ادعاء نجاح مبكر. |
| إلغاء شحنة صادرة | يسجل طلب متابعة؛ يلزم تأكيد الناقل مستقلًا. |
| استرداد جزئي/كامل | إجراء أدمن بمبلغ وسبب ومعرف طلب، يتحقق من المتبقي ومن نجاح المزود. الانقطاع يبقي حالة غير مؤكدة حتى المطابقة؛ لا يكرر الاسترداد. |
| تغير حالة النقل | تُجلب الحالة الحالية من API؛ لا يُعتمد رابط أو رقم تتبع يرسله الإشعار مباشرة. |

أرقام الفواتير وعمليات الدفع مختلفة: فاتورة واحدة قد تحمل عدة محاولات بطاقة. تُحفظ كلها ولا تُستبدل المحاولة الفاشلة بالتالية. يُربط التحصيل الذي موّل الشحنة بنتيجتها؛ التقرير المالي يخصم استرداده من صافي البيع والربح التقديري، مع بقاء تكلفة الناقل ورسوم الدفع تقديرات حتى كشف التسوية. المدفوعات الزائدة تظهر للمراجعة ولا تُحسب تلقائيًا كبيع جديد.

الأقفال محفوظة في SQLite وتجدد أثناء المعالجة، وانتقالات الإصدار تمنع تكراره. عامل المتابعة يبدأ مع `server/index.js`، ويعالج حتى عشرة طلبات في الدورة كل دقيقة عندما تتوفر مفاتيح المزودين، للطلبات في آخر 30 يومًا؛ التحديث اليدوي متاح أيضًا. الفواتير الجديدة تنتهي بعد 30 دقيقة. العمليات الغامضة تبقى محفوظة بعد إعادة تشغيل التطبيق، ولا تُعاد الكتابة لدى المزود لمجرد انتهاء المهلة. البحث عن عمليات غامضة محدود بصفحات API المتاحة؛ يلزم تحقيق يدوي عندما لا يمكن إثبات المطابقة. لا يوجد زر لفرض «مدفوع» أو تصفير محاولة غامضة.

### إشعارات الدفع والشحن

من «ربط ميسر» انسخ رابط الإشعارات وأنشئ سرًا مخصصًا، ثم أضفهما في حساب ميسر مع أحداث الدفع والاسترداد والحجز والتحصيل والإلغاء. إذا أرسل ميسر رمز تحقق، يظهر للأدمن لمدة 30 دقيقة. تغيير السر يتطلب تحديثه في ميسر. هذه **إشعارات معاملات** وليست مسار نشر؛ النشر يظل GitHub Actions فقط.

- `POST /api/webhooks/moyasar`: يتحقق من `secret_token` ووضع live/test، ثم يعيد قراءة الفاتورة من API؛ حالة `paid` في جسم الإشعار لا تكفي. يتعامل مع إعادة إرسال الإشعار دون إعادة إصدار.
- `POST /api/webhooks/shipping`: يتحقق من مفتاح المزود في `Authorization` ويعيد قراءة الطلب قبل تحديث الحالة والتتبع.
- طلبات العميل تتطلب ملكية الجلسة؛ تفاصيل ومعالجة الاسترداد وربط فاتورة غامضة تتطلب جلسة أدمن. ربط الفاتورة الغامضة يطابق مرجع الطلب ومعرف محاولة الإنشاء والمبلغ والعملة.

### اختبارات دورة الحياة

اختبارات Node المعزولة تغطي رفض البطاقة، التحصيل والحجز الجزئي، انتهاء/إلغاء/فشل الفاتورة، الاستبدال الصريح، التكرار المتزامن، الدفع المتأخر، غموض الإنشاء والإصدار، ارتفاع التكلفة، الاسترداد الجزئي والكامل وغموضه، الإشعارات المزورة أو المكررة، العامل الدوري، الملكية، والبحث والتقارير. اختبارات WebKit للجوال وChromium للكمبيوتر تتحقق من إعادة الدفع والمتابعة وعرض الأرقام والاسترداد في الأدمن. كلها تستخدم مزودين محاكيين دون دفع أو شحن حقيقي؛ اختبار ربط حسابات المزودين يبقى مطلوبًا قبل الإطلاق.

## النشر التلقائي: GitHub Actions فقط

`.github/workflows/deploy.yml` يفحص كل PR، وكل push على `main` يجتاز الفحوصات ثم ينشر SHA نفسه عبر SSH مقيد. أزيل مستمع webhook ومسار PM2 البديل منعًا لتعارض مسارات النشر.

أسرار GitHub المطلوبة: `VPS_HOST`, `VPS_USER`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS`. مفتاح CI لا يملك shell عامًا؛ ينفذ `deploy <sha>` فقط. سكربت السيرفر المثبت كـ root يجلب `main`، ويبني الصورة، ويختبرها، ويأخذ نسخة SQLite متسقة ونسخة `.env`، ثم يختبر التهيئة على نسخة من البيانات ويستبدل حاوية التطبيق. عند الفشل يرجع صورة التطبيق السابقة دون استعادة قاعدة قديمة فوق بيانات جديدة.

على السيرفر الحالي، البيانات الدائمة في `/home/hesham/shipping-platform/data` وملف الإعداد في `/home/hesham/shipping-platform/.env`. لا تستبدلهما بملفات المستودع. إعداد النشر في `/etc/shipping-platform`، والنسخ الاحتياطية في `/var/lib/shipping-platform/backups`.

الترقيات تضيف جداول الطلبات والمالية والتسلسل وسجل دورة الحياة والأقفال ومحاولات الدفع والاسترداد؛ لا تحذف أو تعدّل صفوف الجداول القديمة. جدول إعداد Tap القديم يُحتفظ به دون استخدام لحماية البيانات السابقة، لكن لا توجد بوابة Tap أو واجهة/API لتشغيلها.

## التحقق المحلي

```sh
docker build -t shipping-check .
bash ops/check-image.sh shipping-check "$PWD"
```

الاختبارات تستخدم قواعد مؤقتة ومزودين محاكيين داخل عملية الاختبار، ولا تتصل بمزود شحن أو دفع. تغطي الأدمن، الحد الأدنى لكلمة المرور، الحفظ، المرسل، الملكية، التسعير، المبلغ والعملة، منع تكرار الشحن، وإلغاء الجلسات. تبقى اختبارات التكامل مع حسابات المزودين خطوة منفصلة.

## مراجع المزود

- [ربط النظام وطلب الانتقال للإنتاج](https://help.torod.co/en/support/solutions/articles/10000024545)
- [Create Address: عنوان الاستلام](https://docs.torod.co/docs/torod-references/20aa485a9a164-create-address)
- [فواتير ميسر وعملياتها](https://docs.moyasar.com/api/invoices/04-show-invoice)
- [إلغاء فاتورة ميسر](https://docs.moyasar.com/api/invoices/06-cancel-invoice)
- [استرداد عملية ميسر](https://docs.moyasar.com/api/payments/05-refund-payment)
- [التحقق من إشعارات ميسر](https://docs.moyasar.com/api/other/webhooks/webhook-reference)
- [قوائم المدن](https://docs.torod.co/docs/torod-references/753df7841dd2d-get-all-cities)

MIT


### Shipping contact email

Sender and recipient email inputs are omitted from the customer form and chat.
The server fixes both integration emails to `info@lamha.sa` in `server/contact.js`,
ignoring email values sent by older clients. Existing order history is not rewritten.
Torod documents email as required for both [Create Address](https://docs.torod.co/docs/torod-references/20aa485a9a164-create-address)
and [Create Order](https://docs.torod.co/docs/torod-references/ba49bc7f23561-create-order).
This is the platform contact email, not a customer's personal address.


## Security deployment and recovery

Provider credentials and the webhook secret use authenticated AES-256-GCM encryption.
The 32-byte key is mounted read-only from `/etc/shipping-platform/secrets/shipping_master_key`
to `/run/secrets/shipping_master_key`; it must never be committed or printed.
Tests create a temporary key and use `SECRETS_ENCRYPTION=enabled`.
For production upgrades, deploy the compatible reader first, verify health, then create
`/etc/shipping-platform/secrets/encryption-enabled` and run the database migration with
that release. Keep this release as the minimum rollback version after activation.
The original environment file and provider credential values remain unchanged.

New administrator passwords require 15 characters. Existing passwords still verify;
a short password must be changed before privileged writes. New sessions use an HttpOnly,
SameSite=Strict cookie and store only token hashes in SQLite. Existing header sessions
can migrate to a cookie during their remaining lifetime. New installations require
an `ADMIN_SETUP_TOKEN` supplied privately by the operator. Never reopen anonymous setup.

In **حماية الإدارة**, enroll a TOTP authenticator and confirm its code before enabling it.
Activation revokes previous sessions and displays one-use recovery codes once.
Keep those codes offline or in a password manager. Administrator login uses passwords and
optional TOTP, not paid SMS. New admin sessions last 30 days; sensitive writes require
reauthentication within 15 minutes. Use the security panel to reauthenticate without logging
out and to revoke other sessions. Older sessions retain their original expiry.

Install `ops/backup-server.sh`, `ops/backup-crypto.cjs` and the backup systemd units for
15-minute encrypted local backups. `/etc/shipping-platform/backup.key` is a separate
32-byte recovery key. Archives include SQLite, `.env`, and the provider encryption key;
keep an independent protected copy of the backup key. Each backup is authenticated,
restored in a temporary directory, and checked with SQLite integrity_check.
Local encrypted copies are retained for 48 hours. Off-server replication remains pending
until the owner supplies a destination; local backups do not protect against server loss.
Earlier deployment backups remain root-only and are not retroactively encrypted.

Customer API responses omit transaction history, provider errors and duplicate provider
identifiers. Customer cancellation endpoints reject requests; cancellation/refunds remain
administrator operations. The waybill button is hidden while branding approval is pending.
Production dependency audits block high/critical advisories in CI, with weekly dependency
update proposals. Browser headers restrict scripts to this origin and prevent framing.


## Authentica SMS and remembered customers

Open **ربط Authentica** in Admin. Enter the application token and SMS template ID from
Authentica, then save and verify the balance connection. The token is encrypted as a
protected setting and only its last four characters are returned to the browser.
Balance is provider credits, not SAR. Saving, balance refresh and browsing logs send no SMS.

Use your own phone for an explicit, chargeable test send and enter the received OTP.
Only after a successful send/verify test can customer verification be enabled and saved.
Changing the token or template invalidates pending challenges and requires a new test.
Removing the integration disables new SMS, preserves audit history and does not delete orders.
There is no automatic fallback channel: requests explicitly use `method: "sms"`.

Customers open the shipment form directly, with optional login in the header. Before a
new order is created, the enabled integration requires verification of the sender phone.
The form is retained while the verification dialog is open; SMS is only sent by clicking
its send button. A verified customer session lasts up to 90 days and skips SMS for the
same sender phone. Sessions use HttpOnly/Secure production cookies and hashed server tokens,
survive application redeploys, and support current-device or all-device logout.
Existing guest orders remain accessible using the original browser cookie; they are never
claimed merely because their sender phone matches a newly verified account. Authenticated
new orders belong to the verified account, so that account can access them after another
verified login. Saved address books and merchant roles remain future features.

Limits apply transactionally in SQLite before sending: rolling 24-hour global budget
(default 100 attempts, configurable 1–1000), three sends per phone per 24 hours, a 60-second
phone cooldown and ten sends per IP per hour. Repeated request IDs do not issue another
provider call, including after a timeout. Failed/unknown sends count against the budget
conservatively. Codes are never logged or stored; challenges expire in five minutes and
allow five verification calls, are bound to browser/admin session and purpose, and are
consumed once. Confirm compatible OTP expiry and SMS template settings in Authentica.

The admin history records local request ID, destination, template, purpose, timestamp,
send status, verification outcome/attempts and a sanitized error category. Provider
acceptance is not proof of SMS delivery. Statistics cover requests made by this application,
not all historical usage of the Authentica account; individual billed costs/delivery receipts
are not returned by the documented send endpoint. No production test SMS is sent by CI.


Display formatting uses Latin digits and Gregorian dates in Asia/Riyadh timezone,
including the administrator wallet, OTP history, order events and invoice timestamps.
The shipment form uses matching full-width city/district fields for sender and recipient.
Parcel value/weight request decimal keyboards; box count requests a numeric keyboard and
is restricted to whole numbers 1–100 in both the browser and API. Fractional or malformed
box counts are rejected rather than rounded or stripped of their separator.

### Accounts, merchant links and staff

See [merchant release and operations notes](docs/merchant-release.md) for account-owned pickup reuse, saved addresses, recipient link modes, courier allowlists, sessions, notifications, scoped staff access, CSV exports, worker monitoring, and disposable local preview instructions. Provider warehouses are never imported into customer accounts or inferred by matching a phone number.


### ShipChat production cutover

The canonical public origin is `https://shipchat.app`. Set `PUBLIC_ORIGIN` to it,
use `APP_MODE=live` and `TOROD_BASE_URL=https://torod.co/en/api/`, then enter and
verify production credentials in the admin. Live checkout remains closed until
both providers are verified; changing labels does not convert test credentials.

The original test database remains `data/app.db`. Production uses `data/live.db`;
no test orders, invoices, warehouse IDs, wallet reservations or provider tokens
are copied into active production. Admin identity, sessions, settings and the
order-number sequence are retained. In `/etc/shipping-platform/deploy.conf`,
set `DATABASE_FILE=live.db`, matching `DB_PATH=/app/data/live.db` in `.env`.
Deployment and encrypted scheduled backups use that filename; restore the
backed-up database to the same name and restore its matching encryption key.

Provider dashboards must use these POST endpoints with their configured secrets:
- `https://shipchat.app/api/webhooks/shipping`
- `https://shipchat.app/api/webhooks/moyasar`

Moyasar requires dashboard webhook verification. The old sslip.io shipping host
is retired with HTTP 410; it does not forward payment/shipping notifications.

### Persistent address catalogs

Regions, city lists and loaded district lists are stored in SQLite's
`address_catalogs` table, scoped by provider API base URL. Reads use the saved
copy without requiring provider credentials. A cold list is fetched and saved
only after all pages validate. Empty or malformed replacement lists and failed
refreshes preserve previously saved data. Sandbox data is not used in live mode.

Admin → Torod → Refresh cities and districts updates all cities and previously
loaded district lists in the background. Other district lists are saved on first
use. The last successful city update and refresh failures are visible in admin;
existing saved lists remain usable while a refresh runs. SQLite backups include
these catalogs. First production download still requires production credentials.

The customer login button remains visible even before SMS configuration; the
OTP dialog explains unavailability and disables sending until Authentica is
configured and enabled. Existing authenticated sessions retain account access.
