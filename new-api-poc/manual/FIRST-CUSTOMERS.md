# Fakkah AI — first customers

This is launch copy and a pilot checklist, not a public announcement. Send it
only after the [launch gates](LAUNCH.md#before-opening-customer-access) pass.
Use the actual public base URL and the published support contact.

## Announcement draft — Egyptian Arabic

**فكّة AI: مفتاح واحد لنماذج ذكاء اصطناعي متعددة**

لو تطبيقك بيستخدم OpenAI-compatible Chat Completions، تقدر توصله بفكّة AI
وتستخدم موديلات من عائلات GPT وClaude وGemini وDeepSeek وGLM وKimi وGrok.
هتلاقي أسماء الموديلات وأسعارها في الكتالوج، وتقدر تتابع الاستهلاك والرصيد من
لوحة التحكم. كل حساب له مفتاح API واحد وتقدر تغيّره لو احتجت.

البداية بدعوات. الشحن بتحويل يدوي، والرصيد بيتضاف بعد تأكيد وصول التحويل.
افتح دليل الاستخدام من الموقع علشان تعرف عنوان الـAPI وتجرّب أول طلب.
الأسعار والتوافر ممكن يتغيّروا؛ راجع نتيجة آخر اختبار في الكتالوج قبل ما
تعتمد على موديل في تطبيقك.

## English listing

**Fakkah AI — one API key, multiple AI model families**

Use an OpenAI-compatible Chat Completions endpoint to access selected GPT,
Claude, Gemini, DeepSeek, GLM, Kimi and Grok models. See model IDs and unit
prices before making a request, and review usage and balance in your
dashboard. Wallet top-ups are prepaid by manual transfer and credited after
verification. Initial access is by invitation. Catalog listings aren't an
uptime or compatibility guarantee.

## First-customer acceptance

- After the owner checks pass, switch the production Worker to `public`
  access **without** enabling New API self-registration. This makes the
  sign-in UI and API reachable without a preview cookie; it does not create
  accounts or grant model access. Don't share the private preview code with
  customers. Run `node new-api-poc/manual/check-launch.mjs --invite-only` from
  a trusted terminal with `FAKKAH_MONITOR_TOKEN` set. If the check fails, revert
  to `preview` before sending invites.
- Start with a small invited cohort; keep self-registration disabled. Use the
  normal New API admin flow to create each account. Let the customer set or
  replace the initial sign-in credential securely; don't transmit an API key
  or a password in marketing copy or put one in a URL.
- Have the customer open **Wallet**, verify the currency and transfer details,
  and create an order before transferring. Ask for the order number through
  the listed support route, never a payment PIN or banking password.
- Confirm against the actual settled receipt. Use full confirmation when the
  entire amount arrived and partial confirmation only for a short receipt.
  Verify the customer's balance and reconcile it to the receipt before
  accepting more orders. Investigate an overpayment separately.
- Ask the customer to reveal their own key, use the **Guide** base URL and a
  tested Chat Completions model, and verify the usage entry in their
  dashboard. Don't describe untested clients, protocol endpoints, image or
  video generation, or unverified model routes as supported.
- Watch the first requests and transfers for billing or latency issues.
  Check upstream credit and costs before increasing the cohort. If a balance,
  identity or routing issue is unresolved, stop inviting customers and use
  the rollback instructions; do not overwrite or credit balances ad hoc.

### تجربة أول طلب — للعميل بعد تفعيل الدعوة

1. من **Wallet** راجع تفاصيل التحويل وأنشئ طلب شحن قبل التحويل. ما تبعتش
   بيانات دخول البنك أو رمز التحويل السري للدعم. بعد التأكيد راجع المبلغ في
   المحفظة قبل أول طلب.
2. من **API Key** اعرض مفتاح فكة الخاص بيك. احفظه في إعدادات تطبيقك كسِر،
   مش في الكود أو في رابط. من **Guide** انسخ عنوان الـAPI اللي بينتهي بـ`/v1`.
3. جرّب طلب نصّي قصير بـ`gpt-5.6-luna` لو لسه متاح وسعره واضح في الكتالوج.
   المثال اليدوي ده بعد ما تضبط `FAKKAH_API_BASE` و`FAKKAH_API_KEY` في جلسة
   PowerShell خاصة؛ ما تكتبش قيمة المفتاح في سجل الأوامر:

   ```powershell
   $base = $env:FAKKAH_API_BASE.TrimEnd('/')
   $auth = @{ Authorization = "Bearer $env:FAKKAH_API_KEY" }
   $body = @{
     model = 'gpt-5.6-luna'
     max_tokens = 32
     messages = @(@{ role = 'user'; content = 'Reply with one word: ready.' })
   } | ConvertTo-Json -Depth 4
   Invoke-RestMethod "$base/chat/completions" -Method Post -Headers $auth `
     -ContentType 'application/json' -Body $body
   ```

4. افتح **Usage** وطابق اسم الموديل وتكلفة الطلب مع فرق الرصيد. لو ظهر فرق
   غير مفهوم أو الطلب اتكرر، ابعت للدعم رقم الطلب أو وقت الطلب؛ ما تبعتش
   مفتاح الـAPI أو محتوى طلب حساس. دوّر المفتاح لو اتسرّب.

**قبول التجربة (للمشغّل):** دوّن مرجع الشحن في سجل الإدارة فقط، وقارن
المبلغ المستلم بالرصيد المضاف، ثم قارن فرق الرصيد بتكلفة طلب الاستهلاك.
ما توسّعش الدعوات لو فيه فرق غير مفسّر، أو لو ظهر تنبيه رصيد المزوّد، أو لو
مفيش نسخة احتياطية مجدولة حديثة وناجحة. راجع [دليل الإطلاق](LAUNCH.md)
قبل استئناف استقبال المدفوعات.
