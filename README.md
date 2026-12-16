# Fakkah AI

An OpenAI-compatible, prepaid API gateway for text models from seven Sidrune model families: GPT, Claude, DeepSeek, GLM, Kimi, Gemini, and Grok. The customer dashboard provides one managed API key, a wallet, current model prices, and usage history.

## Product behavior

- Customers request a top-up. An administrator verifies the transfer; confirming the full amount credits the requested amount automatically. A partial transfer credits only the received amount.
- Each customer has one active Fakkah API key and can rotate it. The provider keys stay on the server.
- Model prices use the configured Sidrune group rate plus a 30% markup. The catalog imports token-priced models available on the configured channels and excludes image and video models. A catalog listing is not a guarantee of support for other API endpoints.
- The current gateway supports text Chat Completions (`POST /v1/chat/completions`). It does not process online payments.

## Deployment status

**Fakkah is not open for customer sign-ups yet.** The patched New API build under [`new-api-poc/manual`](new-api-poc/manual/README.md) runs on Cloudflare Workers + Containers with Neon PostgreSQL. Staging is private and its database is separate from production.

The separate Worker in `apps/gateway` is an earlier prototype, not the production gateway. Monitor Cloudflare Container usage and Neon plan limits during the pilot.

See the [launch handoff](new-api-poc/manual/LAUNCH.md) for verified deployment status and outstanding launch gates, and the [deployment guide](new-api-poc/manual/README.md) for build and operations instructions.

## Local prototype

The earlier Worker prototype can be run for development with Node.js 24 and npm:

```powershell
npm ci
npm run db:local
npm run dev
```

It opens at `http://127.0.0.1:8787`. It does not contain the production New API gateway or real Sidrune credentials.

## License and source

The New API modification and this distribution are provided under AGPL-3.0. The upstream `LICENSE`, `NOTICE`, and third-party license list are retained. The deployed service provides the corresponding source at `/source` without making the GitHub repository public.

---

# العربية

بوابة API متوافقة مع OpenAI وتعمل بنظام الشحن المسبق، وتجمع نماذج GPT وClaude وDeepSeek وGLM وKimi وGemini وGrok من Sidrune في لوحة واحدة.

## طريقة العمل

- ينشئ العميل طلب شحن. بعد أن يتحقق المدير من التحويل، يضيف تأكيد المبلغ كاملًا القيمة المطلوبة تلقائيًا إلى المحفظة. وإذا وصل المبلغ ناقصًا، يُضاف المبلغ المستلم فقط.
- يحصل كل عميل على مفتاح Fakkah نشط واحد، ويمكنه تدويره. تبقى مفاتيح المزود على الخادم.
- السعر مبني على سعر مجموعة Sidrune مع زيادة 30% فوق التكلفة. الكتالوج يضم النماذج المتاحة على القنوات المفعّلة والتي لها تسعير بالرموز، ويستبعد نماذج الصور والفيديو.
- تدعم البوابة حاليًا واجهة Chat Completions النصية فقط (`POST /v1/chat/completions`) ولا تعالج الدفع الإلكتروني.

## حالة الإطلاق

**تسجيل العملاء العام مغلق حاليًا.** نسخة New API المعدّلة تستخدم Cloudflare Workers + Containers مع Neon PostgreSQL. بيئة الاختبار محمية ولها قاعدة منفصلة عن الإنتاج. لا تحتاج إلى Oracle لهذا المسار.

يوجد Worker منفصل في `apps/gateway` وهو نموذج أولي أقدم، وليس بوابة New API المخصصة للإنتاج. تعليمات الإطلاق ومصدر New API المثبّت والـpatch وإعداد الإنتاج موجودة في [`دليل الإطلاق`](new-api-poc/manual/README.md). يبقى التسجيل مغلقًا حتى تجهيز استضافة HTTPS وتعليمات الدفع والدعم وقنوات العائلات السبع والتحقق من الإنتاج.

## الترخيص والمصدر

التوزيعة وتعديلات New API مرخصة بموجب AGPL-3.0. يحتفظ المستودع بملفات الترخيص والإشعارات وقائمة تراخيص الأطراف الخارجية. يعيد سكربت البناء تكوين المصدر المطابق من نسخة upstream المثبّتة والـpatch الموجود في `new-api-poc/manual/new-api.patch`.
