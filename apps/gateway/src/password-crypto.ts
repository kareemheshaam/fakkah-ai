import { scryptSync, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
export const SCRYPT = {N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024};
export const derive = (password: string, salt: Uint8Array) => scryptSync(password, salt, 32, SCRYPT);
const format = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/;
export function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `scrypt-v1$${Buffer.from(salt).toString('hex')}$${derive(password,salt).toString('hex')}`;
}
export function verifyPassword(password: string, hash: string | null) {
  const parts = hash?.match(format);
  // Equalize the expensive computation even for unknown accounts.
  const salt = Buffer.from(parts?.[1] ?? '00'.repeat(16),'hex');
  const expected = Buffer.from(parts?.[2] ?? '00'.repeat(32),'hex');
  return timingSafeEqual(derive(password,salt),expected) && !!parts;
}
