# نشر نسخة Cloudflare (Workers + D1)

المتطلبات: حساب Cloudflare، ورمز API بصلاحيات:
`Workers Scripts:Edit` · `D1:Edit` · `Workers AI:Read` · `Workers AI:Edit` · `Account Settings:Read`

## 1) إنشاء قاعدة البيانات

```bash
cd worker
npx wrangler d1 create creative-gpt-studio
```
انسخ `database_id` من الناتج وضعه في `worker/wrangler.toml` مكان `TO_BE_CREATED`.

## 2) تطبيق المخطط

```bash
npx wrangler d1 migrations apply creative-gpt-studio --remote
```

## 3) الأسرار

```bash
npx wrangler secret put APP_PASSWORD      # كلمة مرور الدخول (إلزامية)
npx wrangler secret put SESSION_SECRET    # نص عشوائي طويل لتوقيع الجلسات
```

## 4) النشر

```bash
npx wrangler deploy
```
يظهر رابط مثل `https://creative-gpt-studio.<subdomain>.workers.dev`.

## 5) التثبيت على أندرويد

افتح الرابط في Chrome ← القائمة (⋮) ← «إضافة إلى الشاشة الرئيسية». يعمل بعدها كتطبيق مستقل.

## ملاحظات

- الطبقة المجانية: ١٠٠٠٠ نيورون يوميًا، تُصفَّر ٠٠:٠٠ UTC. النماذج التي تحتاج بطاقة دفع غير معروضة في التطبيق.
- ربط `AI` يعني أن التطبيق لا يحتاج أي مفتاح نموذج وقت التشغيل.
- لتحديث الواجهة: `npx wrangler deploy` مرة أخرى.
- حد حجم الملف المرفوع ١٫٤ ميجابايت (قيود D1)؛ الصور الكبيرة تُصغَّر في المتصفح قبل الرفع.
