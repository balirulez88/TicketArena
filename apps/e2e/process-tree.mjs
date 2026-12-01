// Owning the process trees `pnpm verify:e2e` starts (the migrations, the seed, the web app, the
// worker, Playwright), so that stopping a run stops all of them before the run drops the database
// and the containers they use. Tested in tooling/e2e-process-tree.test.mjs.
//
// POSIX: each command gets a process group of its own, so one signal reaches every descendant
// (signalling only the immediate child would reach pnpm or the shell, not Playwright or Next).
// A group of its own would escape an outer supervisor that kills its own group, so the command
// is registered with every enclosing devflow supervisor (DEVFLOW_PROC_REGISTRY, the contract of
// devflow's scripts/lib/proc.mjs: `+pid` when started, `-pid` when finished), and a supervisor
// that stops the run stops this group too. Windows: `taskkill /t` ends the tree by parentage.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { delimiter } from "node:path";

const isWindows = process.platform === "win32";
const REGISTRY_ENV = "DEVFLOW_PROC_REGISTRY";

function note(registries, line) {
  for (const file of registries) {
    try {
      appendFileSync(file, `${line}\n`);
    } catch {
      // The enclosing supervisor has finished; nothing to tell it.
    }
  }
}

/** Whether any process of the group led by `pid` is still running (POSIX). */
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Starts a command as an owned process tree. `exited` resolves with its exit code once the
 * command has finished and, on POSIX, every straggler of its group is gone. `stop()` ends the
 * whole tree: politely first (SIGTERM to the group), forcibly after `graceMs`, and resolves only
 * when nothing of it is left, or after `graceMs` more at worst. `kill()` ends it at once.
 */
export function startOwned(command, args, { env, cwd, shell = false, stdio = "inherit" }) {
  const registries = String(env[REGISTRY_ENV] ?? "")
    .split(delimiter)
    .filter(Boolean);
  const child = spawn(command, args, { cwd, env, shell, stdio, detached: !isWindows });
  const pid = child.pid;
  if (pid !== undefined) {
    note(registries, `+${pid}`);
  }
  const finished = new Promise((done) => {
    child.once("error", (error) => {
      console.error(`verify:e2e: cannot start ${command}: ${error.message}`);
      done(1);
    });
    child.once("exit", (code, signal) => done(code ?? (signal === null ? 1 : 128)));
  });
  const exited = finished.then(async (code) => {
    if (pid !== undefined && !isWindows) {
      // Descendants that outlived the command (an orphaned server) belong to the run too.
      signalGroup(pid, "SIGKILL");
      for (let waited = 0; groupAlive(pid) && waited < 5_000; waited += 50) {
        await sleep(50);
      }
    }
    if (pid !== undefined) {
      note(registries, `-${pid}`);
    }
    return code;
  });

  /** Ends the tree at once, synchronously: the last resort when the run itself is exiting. */
  function kill() {
    if (pid === undefined) {
      return;
    }
    if (isWindows) {
      spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
    } else {
      signalGroup(pid, "SIGKILL");
    }
  }

  async function stop({ graceMs = 10_000 } = {}) {
    if (pid === undefined) {
      return;
    }
    if (isWindows) {
      // Console programs ignore a polite taskkill; the tree has to be ended outright.
      kill();
    } else {
      signalGroup(pid, "SIGTERM");
      const ended = await Promise.race([
        finished.then(() => true),
        sleep(graceMs).then(() => false),
      ]);
      if (!ended) {
        kill();
      }
    }
    await Promise.race([exited, sleep(graceMs)]);
  }

  return { pid, exited, stop, kill };
}

/**
 * Runs `onSignal` once on the first SIGINT, SIGTERM, SIGHUP or SIGBREAK, then exits with the signal's
 * conventional code. Later signals while it runs are ignored, so a second Ctrl+C cannot cut a
 * cleanup short (a supervisor's SIGKILL still can; the next run removes what is left).
 */
export function handleTermination(onSignal) {
  let handling = false;
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    // Windows: Ctrl+Break in the console (Ctrl+C can be disabled for a whole process tree there).
    ["SIGBREAK", 149],
  ]) {
    process.on(signal, () => {
      if (handling) {
        return;
      }
      handling = true;
      Promise.resolve()
        .then(() => onSignal(signal))
        .catch((error) => console.error(`verify:e2e: ${error.message}`))
        .finally(() => process.exit(code));
    });
  }
  return () => handling;
}
