import { hash, verify } from "@node-rs/argon2";

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

// argon2id (the package's default algorithm) at OWASP's minimum: 19 MiB, 2 passes, 1 lane. The
// parameters travel inside each hash, so raising them later only affects new hashes (ADR 0032).
const OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

/** The argon2id hash of a password, in PHC string form (`$argon2id$...`). */
export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

// A hash of no account's password: an unknown email is checked against it, so a sign-in costs one
// argon2 verification whether or not the account exists and timing does not tell them apart.
let dummyHash: Promise<string> | undefined;

/**
 * `true` only when `password` matches `passwordHash`. Without a hash (no such account) it still
 * spends a verification and answers `false`.
 */
export async function verifyPassword(
  passwordHash: string | undefined,
  password: string,
): Promise<boolean> {
  if (passwordHash === undefined) {
    dummyHash ??= hashPassword(crypto.randomUUID());
    await verify(await dummyHash, password);
    return false;
  }
  return verify(passwordHash, password);
}
