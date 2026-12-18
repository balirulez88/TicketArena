import { describe, expect, it } from "vitest";
import {
  receivedPasswordResetRequestPayloadSchema,
  userPasswordResetRequestReceivedPayloadSchema,
} from "./user-password-reset-request-received.js";

const parse = (email: string, fields: { readonly requestSeq?: unknown } = { requestSeq: 1 }) =>
  userPasswordResetRequestReceivedPayloadSchema.safeParse({ email, locale: "en", ...fields });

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

  it.each([
    ["missing", {}],
    ["zero", { requestSeq: 0 }],
    ["negative", { requestSeq: -1 }],
    ["fractional", { requestSeq: 1.5 }],
    ["beyond the safe integers", { requestSeq: Number.MAX_SAFE_INTEGER + 1 }],
    ["a string", { requestSeq: "7" }],
  ])("rejects a requestSeq that is %s, naming the field", (_, fields) => {
    const result = parse("buyer@example.com", fields);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["requestSeq"]);
  });

  it("accepts the largest safe integer as requestSeq", () => {
    expect(parse("buyer@example.com", { requestSeq: Number.MAX_SAFE_INTEGER }).success).toBe(true);
  });
});

describe("receivedPasswordResetRequestPayloadSchema", () => {
  const consume = (fields: Record<string, unknown>) =>
    receivedPasswordResetRequestPayloadSchema.safeParse({
      email: "buyer@example.com",
      locale: "en",
      ...fields,
    });

  it("accepts a request recorded before requestSeq existed, without one", () => {
    expect(consume({}).success).toBe(true);
  });

  it("accepts a request with a requestSeq", () => {
    expect(consume({ requestSeq: 7 }).data).toMatchObject({ requestSeq: 7 });
  });

  it("still rejects a requestSeq that is present but invalid, naming the field", () => {
    const result = consume({ requestSeq: 0 });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["requestSeq"]);
  });
});
