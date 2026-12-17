import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mockMailboxBuildProblem } from "./mock-mailbox-build-check";

// The Vercel build (vercel.json's buildCommand) runs this check first, with the environment
// `vercel pull` fetched from the project, so an enabled mock mailbox never becomes a deployment,
// whatever system variables the project exposes to its functions at runtime (ticket 87).

const SCRIPT = join(import.meta.dirname, "mock-mailbox-build-check.ts");

function runCheck(env: Record<string, string | undefined>) {
  const { MOCK_MAILBOX_ENABLED: _inherited, ...base } = process.env;
  return spawnSync(process.execPath, [SCRIPT], {
    env: { ...base, ...env },
    encoding: "utf8",
  });
}

describe("mockMailboxBuildProblem", () => {
  it.each([
    ["unset", undefined],
    ["false", "false"],
  ])("lets the build go on with MOCK_MAILBOX_ENABLED %s", (_case, value) => {
    expect(mockMailboxBuildProblem({ MOCK_MAILBOX_ENABLED: value })).toBeUndefined();
  });

  it.each(["true", "TRUE", "1", "yes", ""])(
    "refuses MOCK_MAILBOX_ENABLED=%j, naming the variable",
    (value) => {
      expect(mockMailboxBuildProblem({ MOCK_MAILBOX_ENABLED: value })).toMatch(
        /MOCK_MAILBOX_ENABLED/,
      );
    },
  );

  it("refuses an enabled mailbox even without any Vercel marker or secret", () => {
    expect(
      mockMailboxBuildProblem({
        MOCK_MAILBOX_ENABLED: "true",
        VERCEL: undefined,
        VERCEL_ENV: undefined,
      }),
    ).toMatch(/MOCK_MAILBOX_ENABLED/);
  });
});

describe("the build check run by Node", () => {
  it("fails the build with an enabled mailbox, naming the variable", () => {
    const result = runCheck({ MOCK_MAILBOX_ENABLED: "true" });

    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/MOCK_MAILBOX_ENABLED/);
  });

  it("passes with the mailbox off", () => {
    expect(runCheck({}).status).toBe(0);
    expect(runCheck({ MOCK_MAILBOX_ENABLED: "false" }).status).toBe(0);
  });
});
