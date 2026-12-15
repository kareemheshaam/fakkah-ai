import { DurableObject } from 'cloudflare:workers';
import { hashPassword, verifyPassword } from './password-crypto';
import type { Env } from './shared';

// No public route, no state writes and no await inside a derivation.
export class PasswordHasher extends DurableObject<Env> {
  hash(password: string) { return hashPassword(password); }
  verify(password: string, encoded: string | null) { return verifyPassword(password,encoded); }
}
