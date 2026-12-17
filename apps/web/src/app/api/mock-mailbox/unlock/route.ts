import { parseMockMailboxEnv } from "@/server/env";
import { createMockMailboxUnlock } from "@/server/mock-mailbox";

/** The mock mailbox page's key form (ticket 87); 404 unless `MOCK_MAILBOX_ENABLED` is `true`. */
export const POST = createMockMailboxUnlock({
  settings: () => parseMockMailboxEnv(process.env),
});
