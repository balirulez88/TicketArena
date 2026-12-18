import { describe, expect, it } from "vitest";
import {
  PG_SNAPSHOT_TEXT_MAX_LENGTH,
  receivedPasswordResetRequestPayloadSchema,
  userPasswordResetRequestReceivedPayloadSchema,
} from "./user-password-reset-request-received.js";

const SNAPSHOT = "740:745:741,743";

const parse = (email: string, fields: { readonly snapshot?: unknown } = { snapshot: SNAPSHOT }) =>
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
    ["empty", { snapshot: "" }],
    ["missing its xip list separator", { snapshot: "740:745" }],
    ["holding a negative id", { snapshot: "-1:745:" }],
    ["holding a non-numeric id", { snapshot: "740:745:abc" }],
    ["holding an id over 20 digits", { snapshot: `1${"0".repeat(20)}:1${"0".repeat(20)}:` }],
    ["a number", { snapshot: 740 }],
  ])("rejects a snapshot that is %s, naming the field", (_, fields) => {
    const result = parse("buyer@example.com", fields);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["snapshot"]);
  });

  it("rejects a well-formed snapshot over its length bound, naming the field, and accepts one at it", () => {
    // `xmin:xmax:` and then running transaction ids, padded to exactly `length` characters.
    const snapshotOf = (length: number) => {
      const first = (length - 4) % 2 === 1 ? "3" : "33";
      return `1:2:${first}${",3".repeat((length - 4 - first.length) / 2)}`;
    };
    const atBound = snapshotOf(PG_SNAPSHOT_TEXT_MAX_LENGTH);
    const overBound = snapshotOf(PG_SNAPSHOT_TEXT_MAX_LENGTH + 1);
    expect([atBound.length, overBound.length]).toEqual([
      PG_SNAPSHOT_TEXT_MAX_LENGTH,
      PG_SNAPSHOT_TEXT_MAX_LENGTH + 1,
    ]);

    const result = parse("buyer@example.com", { snapshot: overBound });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["snapshot"]);
    expect(parse("buyer@example.com", { snapshot: atBound }).success).toBe(true);
  });

  it.each([
    ["with running transactions", SNAPSHOT],
    ["with none running", "740:740:"],
  ])("accepts a pg_snapshot text %s", (_, snapshot) => {
    expect(parse("buyer@example.com", { snapshot }).success).toBe(true);
  });
});

describe("receivedPasswordResetRequestPayloadSchema", () => {
  const consume = (fields: Record<string, unknown>) =>
    receivedPasswordResetRequestPayloadSchema.safeParse({
      email: "buyer@example.com",
      locale: "en",
      ...fields,
    });

  it("accepts a request recorded before the snapshot existed, without one", () => {
    expect(consume({}).success).toBe(true);
  });

  it("accepts a request recorded with a requestSeq by an earlier version, without a snapshot", () => {
    expect(consume({ requestSeq: 7 }).success).toBe(true);
  });

  it("accepts a request with a snapshot", () => {
    expect(consume({ snapshot: SNAPSHOT }).data).toMatchObject({ snapshot: SNAPSHOT });
  });

  it("still rejects a snapshot that is present but invalid, naming the field", () => {
    const result = consume({ snapshot: "740" });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["snapshot"]);
  });
});
