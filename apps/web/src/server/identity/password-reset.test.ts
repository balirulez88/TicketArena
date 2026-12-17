import { randomUUID } from "node:crypto";
import { silentLogger } from "@ticketarena/contracts";
import { setupTestDatabase } from "@ticketarena/test-infra";
import { afterAll, describe, expect, test } from "vitest";
import { lazyBooking } from "../trpc";
import { TokenInvalidError } from "./email-confirmation";
import { hashPassword } from "./password";
import { createPasswordService, PASSWORD_RESET_TTL_MS } from "./password-reset";

// `resetPassword` needs no sign-in and has no rate limit, so a made-up token must cost the server
// no argon2 hash: the password is hashed only once a usable token was found. Observed through the
// service's hasher seam, which here counts calls and hands each to the real argon2id hasher. Real
// Postgres; the clock is the injected `now`.

const database = setupTestDatabase();
const booking = lazyBooking(() => ({ DATABASE_URL: database.url, DATABASE_DRIVER: "pg" }));
const db = () => booking.db();

afterAll(async () => {
  await booking.db().$disconnect();
});

const NEW_PASSWORD = "a brand new passphrase";
const ISSUED_AT = new Date("2027-04-01T10:00:00.000Z");

/** A service whose clock reads `at`, and the passwords it has hashed so far. */
function service(at: Date = ISSUED_AT) {
  const hashed: string[] = [];
  const passwords = createPasswordService({
    db,
    now: () => at,
    logger: silentLogger,
    hashPassword: (password) => {
      hashed.push(password);
      return hashPassword(password);
    },
  });
  return { passwords, hashed };
}

/** A user with one reset link, as `requestReset` issues it; returns the link's token. */
async function userWithResetLink(): Promise<string> {
  const userId = randomUUID();
  const email = `buyer-${userId}@example.com`;
  await db().user.create({
    data: { id: userId, email, passwordHash: "unused", createdAt: ISSUED_AT },
  });
  await service().passwords.requestReset(email, "en");
  const event = await db().identityOutboxEvent.findFirstOrThrow({ where: { aggregateId: userId } });
  const link = (event.payload as { payload: { link: string } }).payload.link;
  return new URL(link, "http://x").searchParams.get("token") ?? "";
}

describe("PasswordService.reset hashes the new password only for a usable token", () => {
  test("an unknown token is TOKEN_INVALID and the hasher is never called", async () => {
    const { passwords, hashed } = service();

    await expect(passwords.reset("A".repeat(43), NEW_PASSWORD)).rejects.toBeInstanceOf(
      TokenInvalidError,
    );

    expect(hashed).toEqual([]);
  });

  test("an expired token is TOKEN_INVALID and the hasher is never called", async () => {
    const token = await userWithResetLink();
    const { passwords, hashed } = service(new Date(ISSUED_AT.getTime() + PASSWORD_RESET_TTL_MS));

    await expect(passwords.reset(token, NEW_PASSWORD)).rejects.toBeInstanceOf(TokenInvalidError);

    expect(hashed).toEqual([]);
  });

  test("a used token is TOKEN_INVALID and the hasher is never called again", async () => {
    const token = await userWithResetLink();
    await service().passwords.reset(token, NEW_PASSWORD);
    const { passwords, hashed } = service();

    await expect(passwords.reset(token, NEW_PASSWORD)).rejects.toBeInstanceOf(TokenInvalidError);

    expect(hashed).toEqual([]);
  });

  test("a usable token hashes the new password once", async () => {
    const token = await userWithResetLink();
    const { passwords, hashed } = service();

    await passwords.reset(token, NEW_PASSWORD);

    expect(hashed).toEqual([NEW_PASSWORD]);
  });
});
