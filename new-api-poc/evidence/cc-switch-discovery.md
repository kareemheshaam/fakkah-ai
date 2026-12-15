# CC Switch desktop discovery (December 13, 2026)

- Installed app version: 4.0.53. OpenCode custom provider type: OpenAI Compatible.
- In a new **unsaved** form, set the OpenAI client base to `http://127.0.0.1:3100/v1`. The first Fetch Models attempt with a dummy invalid key returned `GET /v1/models` → 401 in the gateway request log, with no models available.
- Repeated with the ephemeral normal customer's key. The gateway recorded `GET /v1/models` → 200; CC Switch opened Select models and displayed `fakkah-demo-model`.
- Dismissed the picker and canceled the form. The app returned to the OpenCode provider list without saving or changing any provider. No key value, private app state or screenshot containing unrelated providers is retained here.
- OpenAI SDK verified Chat JSON, SSE and quota, but a CC Switch-managed OpenCode completion session remains untested.
