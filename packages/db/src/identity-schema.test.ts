import { setupTestDatabase } from "@ticketarena/test-infra";
import { afterAll, describe, expect, it } from "vitest";
import { createPrismaClient, type PrismaClient } from "./index";

const database = setupTestDatabase();
let prisma: PrismaClient | undefined;

function client(): PrismaClient {
  prisma ??= createPrismaClient({ connectionString: database.url, driver: "pg" });
  return prisma;
}

afterAll(async () => {
  await prisma?.$disconnect();
});

describe("identity schema", () => {
  it("owns the users and user_sessions tables", async () => {
    const rows = await client().$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'identity' ORDER BY table_name`;

    expect(rows.map((row) => row.table_name)).toEqual(
      expect.arrayContaining(["user_sessions", "users"]),
    );
  });

  it("refuses a second user with the same stored email and a second session with the same token hash", async () => {
    const now = new Date();
    const user = await client().user.create({
      data: {
        id: crypto.randomUUID(),
        email: "one@example.com",
        passwordHash: "h",
        createdAt: now,
      },
    });
    await expect(
      client().user.create({
        data: {
          id: crypto.randomUUID(),
          email: "one@example.com",
          passwordHash: "h",
          createdAt: now,
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });

    const session = {
      userId: user.id,
      tokenHash: "a".repeat(64),
      createdAt: now,
      expiresAt: now,
    };
    await client().userSession.create({ data: { id: crypto.randomUUID(), ...session } });
    await expect(
      client().userSession.create({ data: { id: crypto.randomUUID(), ...session } }),
    ).rejects.toMatchObject({ code: "P2002" });
  });
});
