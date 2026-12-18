import { describe, expect, it } from "vitest";
import { userPasswordResetRequestReceivedPayloadSchema } from "./user-password-reset-request-received.js";

const parse = (email: string) =>
  userPasswordResetRequestReceivedPayloadSchema.safeParse({ email, locale: "en" });

describe("userPasswordResetRequestReceivedPayloadSchema", () => {
  it.each([
    ["a NUL character", "buyer\u0000@example.com"],
    ["a lone high surrogate", "buyer\uD83D@example.com"],
    ["a lone low surrogate", "buyer\uDE00@example.com"],
  ])("rejects an email holding %s, which jsonb cannot store", (_, email) => {
    const result = parse(email);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["email"]);
  });

  it.each([
    ["an ordinary address", "buyer@example.com"],
    ["a valid surrogate pair (an emoji)", "buyer😀@example.com"],
  ])("accepts %s", (_, email) => {
    expect(parse(email).success).toBe(true);
  });
});
