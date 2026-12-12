# مكتبة عقلاني • Aqlani Library
موقع ثابت جاهز لـ Vercel. المحتوى من مجلدات `stories/<id>/story.json` (+ `cover.*` اختياري).

## إضافة رواية
1. حوّل النص/الصور لمجلد بالمهارة `skill/aqlani-story-maker` (أو اكتب story.json بنفسك).
2. حط المجلد جوه `stories/` ثم `git add . && git commit -m "add story" && git push`.
3. Vercel بيشغّل `node build.js` ويولّد `stories/index.json` تلقائياً.

## الرفع المشترك والرغبات
يمكن للزوار إرسال الروايات من صفحة «أرسل رواية للمراجعة». تحفظ المشاركات في `pending/` ولا تظهر للعامة إلا بعد اعتماد المطور لها؛ يستطيع المطور أيضاً رفض المشاركات وحذف الروايات المنشورة وإدارة حالات الرغبات. تُحفظ الروايات والسجلات في GitHub (`stories/` و`data/`)، كما يمكن تحويل البحث الذي لا يعرض نتائج إلى رغبة.

رفع الفصول والروايات منفصل عن إنشاء القوائم؛ يمكن إرسال رواية مستقلة أو إرفاقها بقائمة موجودة. تُحفظ القوائم المنشورة في `data/collections.json` ويظهر كل فصل فيها كقائمة مرتبة تشبه قائمة تشغيل، ويمكن للمستخدم فتح الرواية الكبيرة أولاً ثم اختيار فصل معيّن.

إنشاء قائمة التشغيل متاح من رابط «إنشاء قائمة تشغيل» في القائمة الجانبية أو الإعدادات، وهو نموذج مستقل لا يطلب ملفات قصة أو فصولاً؛ المطلوب عنوان ووصف وصورة غلاف. تحفظ القوائم الجديدة في `pending/collections/` وتنتظر موافقة المطور قبل النشر، ثم يمكن إضافة الفصول إليها من نموذج رفع الرواية.

صفحة الدخول للمطور هي `#/developer`. استخدم قيمة `UPLOAD_PASSWORD` نفسها المسجلة في Vercel. يمكن حفظ اسم المطور وكلمة المرور في المتصفح الشخصي لتجنب تسجيل الدخول في كل مرة؛ تجنب ذلك على الأجهزة المشتركة.

لتفعيل الرفع على Vercel، أضف متغيري بيئة إلى إعدادات المشروع (ولا تضعهما في ملفات الواجهة):
- `GITHUB_TOKEN`: رمز وصول يملك صلاحية `Contents: Read and write` لهذا المستودع.
- `UPLOAD_PASSWORD`: كلمة مرور حساب المطور؛ مطلوبة للمراجعة والحذف وإدارة الرغبات، ولا تطلب من زوار الموقع.

بعدها أعد نشر المشروع. يرسل الزوار رغباتهم والمحتوى للمراجعة دون كلمة مرور.

## النشر على Vercel (مرة واحدة)
ارفع المشروع على GitHub ← Vercel → Add New Project → Import. أضف متغيري البيئة الموضحين أعلاه قبل أول نشر، ثم أعد النشر بعد تغييرهما.

## تجربة محلية
`node build.js && npx serve .`

## واجهة REST للمطور والتطبيقات الخارجية
- GET `/api/library?action=docs`: وصف موجز للواجهة.
- GET `/api/library`: القصص والقوائم والرغبات المنشورة.
- POST `/api/library`: يدعم إجراءات الإرسال والمراجعة والنشر المباشر والتعديل والحذف.
- للمصادقة أرسل `"password":"<UPLOAD_PASSWORD>"` في JSON، أو `Authorization: Bearer <UPLOAD_PASSWORD>`.

أمثلة:
```bash
curl /api/library?action=docs
curl -H "Content-Type: application/json" -d '{"action":"adminData","password":"..."}' /api/library
```

النشر المباشر للمطور:
```json
{"action":"directPublishCollection","password":"...","title":"عنوان القائمة","description":"الوصف","cover":{"type":"image/png","base64":"..."}}
```

تعديل منشور:
```json
{"action":"updateCollection","password":"...","id":"collection-id","title":"عنوان جديد","description":"وصف جديد","removeCover":false}
{"action":"updateStory","password":"...","id":"story-id","title":"عنوان جديد","description":"وصف جديد","removeCover":false}
```

## MCP عبر HTTP
الـEndpoint هو `/api/mcp` ويستخدم JSON-RPC 2.0.

```bash
curl -H "Authorization: Bearer <UPLOAD_PASSWORD>" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' \
  https://YOUR-DOMAIN/api/mcp
```

يمكن إرفاق MCP بأي عميل يدعم MCP HTTP/Streamable HTTP، مثل عملاء الذكاء الاصطناعي التي تتيح عنوان خادم مخصص وAuthorization Header. الأدوات المتاحة: قراءة المكتبة، إرسال قصة أو قائمة للمراجعة، النشر المباشر، تعديل الروايات والقوائم، الحذف، وقراءة بيانات لوحة المطور. لا تشارك كلمة المرور مع المستخدمين ولا تضعها في واجهة المتصفح غير المحمية.
