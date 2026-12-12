# مكتبة عقلاني • Aqlani Library
موقع ثابت جاهز لـ Vercel. المحتوى من مجلدات `stories/<id>/story.json` (+ `cover.*` اختياري).

## إضافة رواية
1. حوّل النص/الصور لمجلد بالمهارة `skill/aqlani-story-maker` (أو اكتب story.json بنفسك).
2. حط المجلد جوه `stories/` ثم `git add . && git commit -m "add story" && git push`.
3. Vercel بيشغّل `node build.js` ويولّد `stories/index.json` تلقائياً.

## النشر على Vercel (مرة واحدة)
ارفع المشروع على GitHub ← Vercel → Add New Project → Import. مفيش إعدادات إضافية (vercel.json جاهز).

## تجربة محلية
`node build.js && npx serve .`
