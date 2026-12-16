import { DurableObject } from "cloudflare:workers";
import { Container } from "@cloudflare/containers";
import { setEdgeAddressProof } from "./edge-address";

interface Env {
  NEW_API_CONTAINER_DURABLE: DurableObjectNamespace<NewApiContainerDurable>;
  SOURCE_ASSETS: Fetcher;
  PREVIEW_TOKEN?: string;
  HEALTHCHECK_TOKEN?: string;
  SIDRUNE_BUDGET_CHANNEL_IDS?: string;
  ACCESS_MODE: "preview" | "public";
  SQL_DSN: string;
  SESSION_SECRET: string;
  CRYPTO_SECRET: string;
  SESSION_COOKIE_TRUSTED_URL: string;
  NODE_NAME: string;
  CONTAINER_REVISION: string;
}

const previewCookie = "fakkah_newapi_preview";
const previewPath = "/_preview";
const sourcePath = "/source";
const sourceArchivePath = "/source.zip";
const healthPath = "/_health";
const budgetPath = "/_ops/sidrune-budget";
const internalBudgetPath = "/api/fakkah/internal/sidrune-budget";
const containerPort = 3000;
const containerIdleTimeoutMs = 5 * 60 * 1000;
const containerStartupTimeoutMs = 180 * 1000;
const containerProbeTimeoutMs = 2 * 1000;
const noStore = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

function newApiContainer(env: Env) {
  // A named DO can still be running the previous image after a Worker deploy.
  // Bump this value for each container release so requests use the new image.
  if (!/^[a-z0-9-]{1,64}$/.test(env.CONTAINER_REVISION)) throw new Error("invalid_container_revision");
  return env.NEW_API_CONTAINER_DURABLE.getByName(`fakkah-newapi-${env.CONTAINER_REVISION}`);
}

type AppStatus = { success?: boolean; data?: { setup?: boolean; fakkah_manual_mode?: boolean; register_enabled?: boolean; user_agreement_enabled?: boolean; privacy_policy_enabled?: boolean; fakkah_payment_configured?: boolean } };
type CatalogStatus = { success?: boolean; data?: { model_name?: string; billing_mode?: string; billing_expr?: string }[] };

async function healthCheck(env: Env): Promise<Response> {
  try {
    const container = newApiContainer(env);
    const origin = new URL(env.SESSION_COOKIE_TRUSTED_URL).origin;
    const get = async <T>(path: string): Promise<T> => {
      const response = await container.fetch(new Request(new URL(path, origin), {
        headers: { Accept: "application/json", "Accept-Language": "en" },
        signal: AbortSignal.timeout(containerStartupTimeoutMs + 10_000),
      }));
      if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) {
        await response.body?.cancel();
        throw new Error("healthcheck_upstream");
      }
      return (await response.json()) as T;
    };
    const status = await get<AppStatus>("/api/status");
    const catalog = await get<CatalogStatus>("/api/pricing");
    const rows = Array.isArray(catalog.data) ? catalog.data : [];
    const priced = rows.filter((row) => row.model_name && row.billing_mode === "tiered_expr" && row.billing_expr).length;
    const ready = status.success === true && status.data?.setup === true && status.data?.fakkah_manual_mode === true &&
      (env.ACCESS_MODE !== "preview" || status.data?.register_enabled === false) &&
      catalog.success === true && rows.length > 0 && priced === rows.length;
    return Response.json({
      ready,
      models: rows.length,
      priced,
      registration_open: status.data?.register_enabled === true,
      legal_configured: status.data?.user_agreement_enabled === true && status.data?.privacy_policy_enabled === true,
      payment_configured: status.data?.fakkah_payment_configured === true,
    }, { status: ready ? 200 : 503, headers: noStore });
  } catch {
    console.error("Fakkah health check could not reach New API");
    return Response.json({ ready: false }, { status: 503, headers: noStore });
  }
}

function authorizedMonitor(request: Request, env: Env): boolean {
  const token = env.HEALTHCHECK_TOKEN;
  return request.method === "GET" && !!token && secureEqual(request.headers.get("Authorization") ?? "", `Bearer ${token}`);
}

async function budgetCheck(env: Env): Promise<Response> {
  try {
    const response = await newApiContainer(env).fetch(new Request(new URL(internalBudgetPath, env.SESSION_COOKIE_TRUSTED_URL), {
      headers: { Authorization: `Bearer ${env.HEALTHCHECK_TOKEN}`, Accept: "application/json" },
      signal: AbortSignal.timeout(containerStartupTimeoutMs + 20_000),
    }));
    if (response.ok && response.headers.get("Content-Type")?.includes("application/json")) {
      const result = await response.json() as { checked?: number; credit_low?: boolean; daily_spend_high?: boolean };
      if (result?.checked === 7 && typeof result.credit_low === "boolean" && typeof result.daily_spend_high === "boolean") {
        return Response.json({ checked: result.checked, credit_low: result.credit_low, daily_spend_high: result.daily_spend_high }, { headers: noStore });
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // Never log provider responses, amounts, or credentials.
  }
  return Response.json({ checked: 0 }, { status: 503, headers: noStore });
}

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

function previewCookieResponse(token: string): Response {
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

function correspondingSourcePage(): Response {
  const archive = sourceArchivePath;
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fakkah AI source code</title><main><h1>Corresponding source code</h1><p>This service runs a modified New API build under the GNU Affero General Public License, version 3 or later.</p><p><a href="${archive}">Download the source and build materials</a></p><p>The archive contains the exact pinned upstream source, Fakkah modifications, build instructions, and applicable license notices. It does not contain service credentials.</p></main></html>`,
    {
      headers: {
        "Cache-Control": "public, max-age=3600",
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "Content-Type": "text/html; charset=utf-8",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

function withSourceLink(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.append(
    "Link",
    `<${new URL(sourcePath, origin).toString()}>; rel="alternate"; type="text/html"; title="Corresponding Source"`,
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function containerEnvironment(env: Env): Record<string, string> {
  return {
    HOST: "0.0.0.0",
    PORT: String(containerPort),
    TZ: "Africa/Cairo",
    DEFAULT_LANGUAGE: "en",
    FAKKAH_MANUAL_MODE: "true",
    GENERATE_DEFAULT_TOKEN: "false",
    DEBUG: "false",
    ERROR_LOG_ENABLED: "false",
    BATCH_UPDATE_ENABLED: "false",
    TRUSTED_PROXIES: "none",
    FAKKAH_CLOUDFLARE_EDGE_ADDRESS: "true",
    SESSION_COOKIE_SECURE: "true",
    SESSION_COOKIE_TRUSTED_URL: env.SESSION_COOKIE_TRUSTED_URL,
    SESSION_SECRET: env.SESSION_SECRET,
    CRYPTO_SECRET: env.CRYPTO_SECRET,
    SQL_DSN: env.SQL_DSN,
    NODE_NAME: env.NODE_NAME,
    HEALTHCHECK_TOKEN: env.HEALTHCHECK_TOKEN ?? "",
    SIDRUNE_BUDGET_CHANNEL_IDS: env.SIDRUNE_BUDGET_CHANNEL_IDS ?? "",
  };
}

// Retained for rollback while Cloudflare's previous default scheduler is retired.
// The active route uses NewApiContainerDurable below.
export class NewApiContainer extends Container<Env> {
  defaultPort = containerPort;
  sleepAfter = "5m";
  enableInternet = true;
  entrypoint = ["/new-api", "--log-dir", "/data/logs"];
  envVars: Record<string, string> = containerEnvironment(this.env);
}

export class NewApiContainerDurable extends DurableObject<Env> {
  private startup: Promise<void> | undefined;
  private ready = false;

  private async startAndWaitForReady(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("container_unavailable");

    if (!container.running) {
      container.start({
        image: container.images.newapi,
        instance: "basic",
        enableInternet: true,
        entrypoint: ["/new-api", "--log-dir", "/data/logs"],
        env: containerEnvironment(this.env),
      });
    }
    await container.setInactivityTimeout(containerIdleTimeoutMs);

    const deadline = Date.now() + containerStartupTimeoutMs;
    const port = container.getTcpPort(containerPort);
    while (Date.now() < deadline) {
      let response: Response | undefined;
      try {
        response = await port.fetch(
          new Request("http://container/api/status", {
            headers: { Accept: "application/json", "Accept-Language": "en" },
            signal: AbortSignal.timeout(containerProbeTimeoutMs),
          }),
        );
      } catch {
        // The listener is not ready yet; retry until the startup deadline.
      }
      if (response?.status === 200 && response.headers.get("Content-Type")?.includes("application/json")) {
        await response.body?.cancel();
        return;
      }
      await response?.body?.cancel();
      await scheduler.wait(1_000);
    }
    throw new Error("container_not_ready");
  }

  private async ensureReady(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("container_unavailable");
    if (this.startup) {
      await this.startup;
      return;
    }
    if (this.ready && container.running) return;
    this.ready = false;
    this.startup = this.startAndWaitForReady().then(() => {
      this.ready = true;
    }).finally(() => {
      this.startup = undefined;
    });
    await this.startup;
  }

  async fetch(request: Request): Promise<Response> {
    await this.ensureReady();
    const container = this.ctx.container;
    if (!container) throw new Error("container_unavailable");
    try {
      const url = new URL(request.url);
      url.protocol = "http:";
      return await container.getTcpPort(containerPort).fetch(url.toString(), request);
    } catch (error) {
      this.ready = false;
      throw error;
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const previewToken = env.PREVIEW_TOKEN ?? "";
    const previewEnabled = env.ACCESS_MODE === "preview";
    if ((!previewEnabled && env.ACCESS_MODE !== "public") || (previewEnabled && !previewToken)) {
      return new Response("Not found", { status: 404, headers: noStore });
    }
    const cookie = cookieValue(request, previewCookie);
    const hasPreviewCookie =
      previewEnabled && cookie !== undefined && secureEqual(cookie, previewToken);

    if (url.pathname === internalBudgetPath) {
      return new Response("Not found", { status: 404, headers: noStore });
    }
    if (url.pathname === healthPath || url.pathname === budgetPath) {
      if (!authorizedMonitor(request, env)) {
        return new Response("Not found", { status: 404, headers: noStore });
      }
      return url.pathname === healthPath ? healthCheck(env) : budgetCheck(env);
    }

    if (url.pathname === previewPath) {
      if (!previewEnabled) return new Response("Not found", { status: 404, headers: noStore });
      if (request.method === "GET") return previewPage();
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: noStore });

      const origin = request.headers.get("Origin");
      if (origin !== url.origin || !request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) {
        return new Response("Forbidden", { status: 403, headers: noStore });
      }
      const form = await request.formData();
      const code = form.get("code");
      if (typeof code !== "string" || !secureEqual(code, previewToken)) {
        return new Response("Invalid preview code", { status: 401, headers: noStore });
      }
      return previewCookieResponse(previewToken);
    }

    if (previewEnabled && !hasPreviewCookie) {
      return new Response("Not found", { status: 404, headers: noStore });
    }

    if (url.pathname === sourcePath) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: noStore });
      }
      const response = correspondingSourcePage();
      if (previewEnabled) response.headers.set("Cache-Control", "private, no-store");
      return request.method === "HEAD" ? new Response(null, { headers: response.headers }) : response;
    }

    if (url.pathname === sourceArchivePath) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: noStore });
      }
      const response = await env.SOURCE_ASSETS.fetch(new Request(url.origin + sourceArchivePath, { method: request.method }));
      const headers = new Headers(response.headers);
      headers.set("X-Content-Type-Options", "nosniff");
      if (previewEnabled) headers.set("Cache-Control", "private, no-store");
      if (response.ok) headers.set("Content-Disposition", 'attachment; filename="fakkah-ai-source.zip"');
      return new Response(response.body, { status: response.status, headers });
    }

    try {
      const container = newApiContainer(env);
      const headers = new Headers(request.headers);
      const cookies = (headers.get("Cookie") ?? "").split(";")
        .map((item) => item.trim())
        .filter((item) => item && !item.startsWith(previewCookie + "="));
      if (cookies.length) headers.set("Cookie", cookies.join("; "));
      else headers.delete("Cookie");
      await setEdgeAddressProof(request, headers, new URL(env.SESSION_COOKIE_TRUSTED_URL).origin, env.SESSION_SECRET);
      const response = await container.fetch(new Request(request, { headers }));
      return withSourceLink(response, url.origin);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = /container_not_ready|timeout|timed out|start/i.test(message)
        ? "container_not_ready"
        : "container_request_failed";
      console.error("NewAPI durable container request failed", { code });
      return new Response("Gateway is starting or temporarily unavailable", {
        status: 503,
        headers: { ...noStore, "Retry-After": "10" },
      });
    }
  },
};
