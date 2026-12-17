import { parseMockMailboxEnv } from "@/server/env";
import { createMockMailboxEndpoint } from "@/server/mock-mailbox";
import { sharedBooking } from "@/server/trpc";

export const dynamic = "force-dynamic";

/** The mock mailbox's data endpoint (ticket 87); 404 unless `MOCK_MAILBOX_ENABLED` is `true`. */
export const GET = createMockMailboxEndpoint({
  settings: () => parseMockMailboxEnv(process.env),
  db: sharedBooking.db,
});
