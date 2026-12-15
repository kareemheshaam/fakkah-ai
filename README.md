# Fakkah AI

An OpenAI-compatible, prepaid API gateway for text models from seven Sidrune model families: GPT, Claude, DeepSeek, GLM, Kimi, Gemini, and Grok. The customer dashboard provides one managed API key, a wallet, current model prices, and usage history.

## Product behavior

- Customers request a top-up. An administrator verifies the transfer; confirming the full amount credits the requested amount automatically. A partial transfer credits only the received amount.
- Each customer has one active Fakkah API key and can rotate it. The provider keys stay on the server.
- Model prices use the configured Sidrune group rate plus a 30% markup. The catalog excludes image, video, audio, and embedding models.
- The current gateway supports text Chat Completions (`POST /v1/chat/completions`). It does not process online payments.

## Deployment status

**Fakkah is not open for customer sign-ups yet.** The tested application is the patched New API build under [`new-api-poc/manual`](new-api-poc/manual/README.md). Its production package uses Neon PostgreSQL and a TLS reverse proxy. The local Linux ARM64 image was built and its health and guide routes returned HTTP 200; it has not been deployed to a production host.

The separate Cloudflare Worker in `apps/gateway` is an earlier prototype. It is not the New API production gateway. Do not deploy it as the customer service. Cloudflare Containers can host a private preview on the already-paid Workers plan, but usage beyond the included monthly container allowance can incur additional charges. The private preview requires explicit budget approval before deployment.

The launch checklist, pinned upstream source, patch, build scripts, and production configuration are in [`new-api-poc/manual/README.md`](new-api-poc/manual/README.md). Keep registration closed until HTTPS hosting, payment instructions, support contact, all seven provider channels, source publication, and production acceptance are complete.

## Local prototype

The earlier Worker prototype can be run for development with Node.js 24 and npm:

```powershell
npm ci
npm run db:local
npm run dev
```

It opens at `http://127.0.0.1:8787`. It does not contain the production New API gateway or real Sidrune credentials.

## License and source

The New API modification and this distribution are provided under AGPL-3.0. The upstream `LICENSE`, `NOTICE`, and third-party license list are retained in this repository. The pinned build script reconstructs the corresponding source from the upstream commit and `new-api-poc/manual/new-api.patch`.

---

# العربية

بوابة API متوافقة مع OpenAI وتعمل بنظام الشحن المسبق، وتجمع نماذج GPT وClaude وDeepSeek وGLM وKimi وGemini وGrok من Sidrune في لوحة واحدة.

## طريقة العمل

- ينشئ العميل طلب شحن. بعد أن يتحقق المدير من التحويل، يضيف تأكيد المبلغ كاملًا القيمة المطلوبة تلقائيًا إلى المحفظة. وإذا وصل المبلغ ناقصًا، يُضاف المبلغ المستلم فقط.
- يحصل كل عميل على مفتاح Fakkah نشط واحد، ويمكنه تدويره. تبقى مفاتيح المزود على الخادم.
- السعر مبني على سعر مجموعة Sidrune مع هامش 30%. يستبعد الكتالوج نماذج الصور والفيديو والصوت وembeddings.
- تدعم البوابة حاليًا واجهة Chat Completions النصية فقط (`POST /v1/chat/completions`) ولا تعالج الدفع الإلكتروني.

## حالة الإطلاق

**تسجيل العملاء العام مغلق حاليًا.** التطبيق الذي بُني وفُحص هو نسخة New API المعدّلة الموجودة في [`new-api-poc/manual`](new-api-poc/manual/README.md)، مع Neon PostgreSQL ووكيل HTTPS. بُنيت صورة Linux ARM64 محليًا، وأعادت واجهتا الصحة والدليل الحالة 200، لكن التطبيق لم يُنشر على خادم إنتاج.

يوجد Worker منفصل في `apps/gateway` وهو نموذج أولي أقدم، وليس بوابة New API المخصصة للإنتاج. تعليمات الإطلاق ومصدر New API المثبّت والـpatch وإعداد الإنتاج موجودة في [`دليل الإطلاق`](new-api-poc/manual/README.md). يبقى التسجيل مغلقًا حتى تجهيز استضافة HTTPS وتعليمات الدفع والدعم وقنوات العائلات السبع والتحقق من الإنتاج.

## الترخيص والمصدر

التوزيعة وتعديلات New API مرخصة بموجب AGPL-3.0. يحتفظ المستودع بملفات الترخيص والإشعارات وقائمة تراخيص الأطراف الخارجية. يعيد سكربت البناء تكوين المصدر المطابق من نسخة upstream المثبّتة والـpatch الموجود في `new-api-poc/manual/new-api.patch`.
