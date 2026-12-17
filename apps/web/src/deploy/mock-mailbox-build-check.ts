/**
 * The Vercel build's guard against the mock mailbox (ticket 87), run first by vercel.json's
 * `buildCommand` with the environment `vercel pull` fetched from the project. The mailbox hands out
 * working confirmation links, so no deployment may enable it. The runtime check
 * (`parseMockMailboxEnv`) sees a Vercel marker only when the project exposes its system variables;
 * this one needs no marker at all: a build for Vercel with the mailbox enabled does not finish.
 *
 * Run by Node directly (`node src/deploy/mock-mailbox-build-check.ts`), so it imports nothing.
 */

type EnvSource = Readonly<Record<string, string | undefined>>;

/** Why the build must stop, or `undefined` when the mailbox is off (unset or exactly `false`). */
export function mockMailboxBuildProblem(env: EnvSource): string | undefined {
  const enabled = env["MOCK_MAILBOX_ENABLED"];
  if (enabled === undefined || enabled === "false") {
    return undefined;
  }
  return `MOCK_MAILBOX_ENABLED is ${JSON.stringify(enabled)}: the mock mailbox must be off on Vercel; remove the variable from the Vercel project or set it to "false"`;
}

if (import.meta.main) {
  const problem = mockMailboxBuildProblem(process.env);
  if (problem !== undefined) {
    process.stderr.write(`mock mailbox build check: ${problem}\n`);
    process.exitCode = 1;
  }
}
