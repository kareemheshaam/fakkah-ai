import { Container, getContainer } from "@cloudflare/containers";

interface Env {
  NEW_API_CONTAINER: DurableObjectNamespace<NewApiContainer>;
  PREVIEW_TOKEN: string;
  SQL_DSN: string;
  SESSION_SECRET: string;
  CRYPTO_SECRET: string;
}

const previewCookie = "fakkah_newapi_preview";
const previewPath = "/_preview";
const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function cookieValue(request: Request, name: string): string | undefined {
  const prefix = `${name}=`;
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const item = part.trim();
    if (item.startsWith(prefix)) return item.slice(prefix.length);
  }
  return undefined;
}

function secureEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function previewPage(): Response {
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Private Fakkah preview</title><main><h1>Private preview</h1><p>Enter the temporary preview code.</p><form method="post" action="/_preview"><label>Preview code <input name="code" type="password" required autocomplete="current-password"></label><button>Continue</button></form></main></html>',
    {
      headers: {
        ...noStore,
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "no-referrer",
      },
    },
  );
}

function previewCookieResponse(request: Request, token: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      ...noStore,
      Location: "/",
      "Set-Cookie": `${previewCookie}=${token}; Path=/; Max-Age=28800; Secure; HttpOnly; SameSite=Strict`,
      "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

export class NewApiContainer extends Container<Env> {
  defaultPort = 3000;
  sleepAfter = "2m";
  enableInternet = true;
  entrypoint = ["/new-api", "--log-dir", "/data/logs"];
  envVars: Record<string, string> = {
      HOST: "0.0.0.0",
      PORT: "3000",
      TZ: "Africa/Cairo",
      DEFAULT_LANGUAGE: "en",
      FAKKAH_MANUAL_MODE: "true",
      GENERATE_DEFAULT_TOKEN: "false",
      DEBUG: "false",
      ERROR_LOG_ENABLED: "false",
      BATCH_UPDATE_ENABLED: "false",
      TRUSTED_PROXIES: "none",
      SESSION_COOKIE_SECURE: "true",
      SESSION_SECRET: this.env.SESSION_SECRET,
      CRYPTO_SECRET: this.env.CRYPTO_SECRET,
      SQL_DSN: this.env.SQL_DSN,
      NODE_NAME: "fakkah-newapi-staging",
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cookie = cookieValue(request, previewCookie);
    const hasPreviewCookie = cookie !== undefined && secureEqual(cookie, env.PREVIEW_TOKEN);

    if (url.pathname === previewPath && request.method === "GET") return previewPage();

    if (url.pathname === previewPath && request.method === "POST") {
      const origin = request.headers.get("Origin");
      if (origin !== url.origin || !request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) {
        return new Response("Forbidden", { status: 403, headers: noStore });
      }
      const form = await request.formData();
      const code = form.get("code");
      if (typeof code !== "string" || !secureEqual(code, env.PREVIEW_TOKEN)) {
        return new Response("Invalid preview code", { status: 401, headers: noStore });
      }
      return previewCookieResponse(request, env.PREVIEW_TOKEN);
    }

    if (!hasPreviewCookie) return new Response("Not found", { status: 404, headers: noStore });

    try {
      return await getContainer(env.NEW_API_CONTAINER).fetch(request);
    } catch {
      return new Response("Gateway is starting or temporarily unavailable", {
        status: 503,
        headers: { ...noStore, "Retry-After": "10" },
      });
    }
  },
};
