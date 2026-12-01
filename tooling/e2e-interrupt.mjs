// `node tooling/e2e-interrupt.mjs <provisioning|running> <signal>`: interrupts a real
// `apps/e2e/run.mjs` and checks what it leaves behind. Needs what `pnpm verify:e2e` needs (Docker,
// `pnpm infra:up`, a build). CI runs it after the E2E suite; run it by hand on other platforms.
//
// provisioning: the signal arrives right after the run starts creating its database and
// containers. running: it arrives once the servers answer and Playwright runs the specs.
// Signals: SIGINT, SIGTERM (POSIX; sent to run.mjs as a supervisor would), SIGBREAK (Windows: a
// genuine Ctrl+Break on the run's own console), SIGKILL (the run gets no say; as devflow does at a
// deadline: `kill -9` of run.mjs's process group and of every group registered in
// DEVFLOW_PROC_REGISTRY on POSIX, `taskkill /t /f` on Windows). After a catchable signal nothing of
// the run may remain: no container, network or database of its owner, nothing on its ports.
// After SIGKILL its labelled leftovers remain, and the next run must remove them.
// In every case the dev resources (the compose services and the `ticketarena` database) and a
// foreign run's container and database (planted here, owner on another host) must survive.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runner = join(root, "apps", "e2e", "run.mjs");
const isWindows = process.platform === "win32";
const OWNER_LABEL = "ticketarena.e2e.owner";
const [phase, signal] = process.argv.slice(2);
const SIGNALS = isWindows ? ["SIGBREAK", "SIGKILL"] : ["SIGINT", "SIGTERM", "SIGKILL"];
const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked && !(["provisioning", "running"].includes(phase) && SIGNALS.includes(signal))) {
  console.error(
    `usage: node tooling/e2e-interrupt.mjs <provisioning|running> <${SIGNALS.join("|")}>`,
  );
  process.exit(2);
}

const say = (message) => process.stdout.write(`e2e-interrupt: ${message}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const run = (command, args) => spawnSync(command, args, { cwd: root, encoding: "utf8" });
const docker = (...args) => run("docker", args);
const lines = (text) => (text ?? "").split(/\r?\n/).filter((line) => line.trim() !== "");
const psql = (sql) =>
  lines(
    docker(
      "compose",
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "ticketarena",
      "-d",
      "postgres",
      "-tAc",
      sql,
    ).stdout,
  );
const failures = [];
const check = (ok, what) => {
  say(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) {
    failures.push(what);
  }
};

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const portTaken = (port) =>
  new Promise((done) => {
    const socket = connect({ port: Number(port), host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });

/**
 * Starts run.mjs with its output in `log`; returns the pid that receives the signal. Windows: a
 * hidden console of its own (`cmd /c` redirecting), so Ctrl+Break reaches the run's processes
 * and nothing else; the returned pid is that console's `cmd.exe`.
 */
function start(log) {
  if (!isWindows) {
    const out = openSync(log, "w");
    // A process group of its own with a registry, as devflow's supervisor starts a gate command.
    const child = spawn(process.execPath, [runner], {
      cwd: root,
      detached: true,
      env: { ...process.env, DEVFLOW_PROC_REGISTRY: registry },
      stdio: ["ignore", out, out],
    });
    closeSync(out);
    return child.pid;
  }
  // `cmd /c`, not a .cmd file: a batch file would stop at "Terminate batch job?" on Ctrl+Break.
  const line = `/d /s /c ""${process.execPath}" "${runner}" > "${log}" 2>&1"`;
  const started = run("powershell", [
    "-NoProfile",
    "-Command",
    `(Start-Process -FilePath cmd.exe -ArgumentList '${line}' -WorkingDirectory '${root}' ` +
      "-WindowStyle Hidden -PassThru).Id",
  ]);
  return Number(started.stdout.trim());
}

/** The groups run.mjs registered and has not reported finished (devflow's `liveNested`). */
function registered() {
  const live = new Set();
  for (const line of lines(existsSync(registry) ? readFileSync(registry, "utf8") : "")) {
    const pid = Number(line.slice(1));
    if (line.startsWith("+")) {
      live.add(pid);
    } else {
      live.delete(pid);
    }
  }
  return [...live];
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Delivers `signal` the way that platform's terminal or supervisor does. */
function send(pid) {
  if (signal === "SIGKILL" && isWindows) {
    run("taskkill", ["/pid", String(pid), "/t", "/f"]);
  } else if (signal === "SIGKILL") {
    killGroup(pid);
    for (const nested of registered()) {
      killGroup(nested);
    }
  } else if (signal === "SIGBREAK") {
    // Ctrl+Break on the run's console reaches every process attached to it, as in a terminal.
    run("powershell", [
      "-NoProfile",
      "-Command",
      "Add-Type -Namespace W -Name C -MemberDefinition '" +
        '[DllImport("kernel32.dll")] public static extern bool FreeConsole(); ' +
        '[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint p); ' +
        '[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);\'; ' +
        `[W.C]::FreeConsole() | Out-Null; [W.C]::AttachConsole(${pid}) | Out-Null; ` +
        "[W.C]::GenerateConsoleCtrlEvent(1, 0) | Out-Null",
    ]);
  } else {
    process.kill(pid, signal);
  }
}

async function until(what, test, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await test();
    if (value) {
      return value;
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const registry = join(tmpdir(), `e2e-interrupt-${randomBytes(3).toString("hex")}.procs`);
const output = (log) => (existsSync(log) ? readFileSync(log, "utf8") : "");
const ownerOf = (log) => /verify:e2e: run (\S+) \(owner (\S+)\)/.exec(output(log));
const portsOf = (log) => /web on port (\d+), worker health on port (\d+)/.exec(output(log));

function leftovers(tag, id) {
  const filter = `label=${OWNER_LABEL}=${tag}`;
  return {
    containers: lines(docker("ps", "--all", "--filter", filter, "--format", "{{.Names}}").stdout),
    networks: lines(docker("network", "ls", "--filter", filter, "--format", "{{.Name}}").stdout),
    databases: psql(
      `select datname from pg_database where datname = 'ticketarena_e2e_${id.replaceAll("-", "_")}'`,
    ),
  };
}

/** A foreign run's container and database, and the dev resources: none of them may be touched. */
function plantSentinels() {
  const suffix = randomBytes(3).toString("hex");
  const foreign = "elsewhere/other/1";
  const image = /image:\s*(nats:\S+)/.exec(
    readFileSync(join(root, "docker-compose.yml"), "utf8"),
  )?.[1];
  const container = `ticketarena-e2e-sentinel-${suffix}`;
  docker("create", "--name", container, "--label", `${OWNER_LABEL}=${foreign}`, image ?? "nats");
  const database = `ticketarena_e2e_sentinel_${suffix}`;
  psql(`create database ${database}`);
  psql(`comment on database ${database} is '${OWNER_LABEL}=${foreign}'`);
  const services = lines(
    docker("compose", "ps", "--status", "running", "--format", "{{.Service}}").stdout,
  ).sort();
  return { container, database, services };
}

function checkSentinels({ container, database, services }) {
  check(
    lines(docker("ps", "--all", "--filter", `name=${container}`, "-q").stdout).length === 1,
    "a foreign run's container survives",
  );
  check(
    psql(`select 1 from pg_database where datname = '${database}'`).length === 1,
    "a foreign run's database survives",
  );
  check(
    psql("select 1 from pg_database where datname = 'ticketarena'").length === 1,
    "the dev database survives",
  );
  const now = lines(
    docker("compose", "ps", "--status", "running", "--format", "{{.Service}}").stdout,
  ).sort();
  check(now.join(",") === services.join(","), `the compose services still run (${now.join(", ")})`);
}

function removeSentinels({ container, database }) {
  docker("rm", "--force", container);
  psql(`drop database if exists ${database}`);
}

function stopDiagnostic(pid, log) {
  if (isWindows) {
    for (const owned of [pid, Number(ownerOf(log)?.[2]?.split("/").pop())]) {
      if (Number.isInteger(owned) && owned > 0 && isAlive(owned)) {
        run("taskkill", ["/pid", String(owned), "/t", "/f"]);
      }
    }
  } else {
    killGroup(pid);
    for (const nested of registered()) {
      killGroup(nested);
    }
  }
}

export async function main({
  createSentinels = plantSentinels,
  startRun = start,
  wait = until,
  stopRun = stopDiagnostic,
  disposeSentinels = removeSentinels,
} = {}) {
  const sentinels = createSentinels();
  const log = join(tmpdir(), `e2e-interrupt-${randomBytes(3).toString("hex")}.log`);
  let stopUnfinished = () => undefined;
  try {
    const pid = startRun(log);
    stopUnfinished = () => stopRun(pid, log);
    say(`run.mjs started (pid ${pid}), output in ${log}`);
    // running: the servers answer before Playwright starts, so the signal meets live servers.
    const trigger = phase === "provisioning" ? /verify:e2e: creating the / : /Running \d+ tests? /;
    await wait(`the ${phase} phase`, () => trigger.test(output(log)), 300_000);
    const [, id, tag] = ownerOf(log) ?? [];
    const runPid = Number(tag?.split("/").pop());
    say(`sending ${signal} during ${phase} to run ${id} (run.mjs pid ${runPid})`);
    send(pid);
    await wait("run.mjs to exit", () => !(isAlive(runPid) || isAlive(pid)), 120_000);
    stopUnfinished = () => undefined;
    const text = output(log);
    check(!/\d+ passed/.test(text), "the run was interrupted before the suite finished");
    if (signal !== "SIGKILL") {
      check(text.includes(`${signal}: stopping`), `run.mjs handled ${signal} itself`);
    }
    const ports = portsOf(log);
    for (const port of ports === null ? [] : ports.slice(1)) {
      await until(
        `port ${port} to be released`,
        async () => !(await portTaken(port)),
        30_000,
      ).catch(() => undefined);
      check(!(await portTaken(port)), `nothing listens on the run's port ${port}`);
    }
    const left = leftovers(tag, id);
    const total = left.containers.length + left.networks.length + left.databases.length;
    if (signal !== "SIGKILL") {
      check(total === 0, `nothing of the run is left (${JSON.stringify(left)})`);
    } else {
      say(`left by the killed run: ${JSON.stringify(left)}`);
      say("starting the next run, which must remove them");
      const next = spawnSync(process.execPath, [runner, "--list"], { cwd: root, encoding: "utf8" });
      check(next.status === 0, `the next run passes (exit ${next.status})`);
      const after = leftovers(tag, id);
      check(
        after.containers.length + after.networks.length === 0,
        `the next run removed the killed run's containers and network (${JSON.stringify(after)})`,
      );
      // A database is only removable once its owner comment exists; a kill before it is reported.
      check(
        after.databases.length === 0 || /owner unknown/.test(next.stdout),
        "the killed run's database is removed or reported",
      );
    }
    checkSentinels(sentinels);
    say(failures.length === 0 ? "all checks passed" : `${failures.length} check(s) failed`);
    return failures.length === 0 ? 0 : 1;
  } finally {
    try {
      await stopUnfinished();
    } finally {
      try {
        disposeSentinels(sentinels);
      } finally {
        rmSync(registry, { force: true });
      }
    }
  }
}

if (invoked) {
  process.exitCode = await main();
}
