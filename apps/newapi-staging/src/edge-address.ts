import { isIP } from "node:net";

export const edgeAddressHeader = "X-Fakkah-Edge-Address";
const encoder = new TextEncoder();

export async function edgeAddressProof(sessionSecret: string, ip: string | null, time = Date.now()): Promise<string | undefined> {
  if (!ip || !/^[0-9a-fA-F:.]{1,45}$/.test(ip) || !isIP(ip)) return;
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(sessionSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const payload = `${Math.floor(time / 1000)} ${ip}`;
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode("fakkah-edge-address-v1\n" + payload));
  return payload + " " + [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function setEdgeAddressProof(request: Request, headers: Headers, origin: string, sessionSecret: string): Promise<void> {
  headers.delete(edgeAddressHeader);
  // Read only the Cloudflare-populated client address from the incoming edge request.
  // Never use x-real-ip/X-Forwarded-For, or accept a client-supplied proof.
  if (!request.cf || new URL(request.url).origin !== origin || !sessionSecret) return;
  const proof = await edgeAddressProof(sessionSecret, request.headers.get("CF-Connecting-IP"));
  if (proof) headers.set(edgeAddressHeader, proof);
}
