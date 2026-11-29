import { createPrismaClient } from "@ticketarena/db";
import { seedCatalog } from "@ticketarena/db/seed";
import { DEFAULT_RELAY_INTERVAL_MS } from "@ticketarena/messaging";
import { createClient } from "redis";
import { parseLoadTestCommand } from "./load-test/command.js";
import { prepareLoadTestEvents } from "./load-test/fixture.js";
import {
  admissionReport,
  oversellReport,
  readAdmissions,
  readRelayRows,
  relayReport,
} from "./load-test/report.js";
import { loadTestVerdict } from "./load-test/verdict.js";

// Entry point for `pnpm --filter @ticketarena/worker loadtest <command>`, run inside the load-test
// Compose stack (infra/load, docs/operations/load-tests.md). Every command prints one JSON object.
async function readStdinJson(): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function main(): Promise<unknown> {
  const command = parseLoadTestCommand(process.argv.slice(2), process.env);
  if (command.kind === "verdict") {
    // Run on the host by infra/load/run.sh, whose exit status this decides.
    const verdict = loadTestVerdict(command.scenario, command.k6Status, await readStdinJson());
    if (!verdict.passed) {
      process.exitCode = 1;
    }
    return verdict;
  }
  if (command.kind === "storm-report") {
    const redis = createClient({ url: command.redisUrl });
    await redis.connect();
    try {
      // No prefix: the worker and the web app use the waiting-room keys unprefixed.
      const admissions = await readAdmissions(redis, "", command.eventId);
      return {
        ...admissionReport(admissions.admittedAtMs, command.admitRate),
        source: "admission log",
        liveAdmissions: admissions.live,
      };
    } finally {
      redis.destroy();
    }
  }
  const prisma = createPrismaClient({ connectionString: command.databaseUrl, driver: "pg" });
  try {
    if (command.kind === "fixture") {
      const now = new Date();
      await seedCatalog(prisma, now);
      return await prepareLoadTestEvents(prisma, now, command.runId);
    }
    const rows = await readRelayRows(prisma, command.since);
    return {
      oversell: await oversellReport(prisma, command.eventId),
      relay: {
        booking: relayReport(rows.booking, DEFAULT_RELAY_INTERVAL_MS),
        payment: relayReport(rows.payment, DEFAULT_RELAY_INTERVAL_MS),
        notification: relayReport(rows.notification, DEFAULT_RELAY_INTERVAL_MS),
      },
    };
  } finally {
    await prisma.$disconnect();
  }
}

try {
  process.stdout.write(`${JSON.stringify(await main(), null, 2)}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
