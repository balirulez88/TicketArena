// Does `protected` in .devflow/config.json cover everything the gate, the final checks and CI
// run? devflow refuses a run whose tree differs from its trusted base in a protected entry
// (devflow README, "Protected paths"), but only for the entries listed: a gate entrypoint added
// without an entry could be turned into a no-op by a ticket. tooling/protected-coverage.test.mjs
// runs this against the repository on every gate, so a new entrypoint cannot land unprotected.
//
// The walk starts at the commands (config gate and checks, every `run:` step of the CI workflow)
// and follows package scripts, `turbo run` tasks into every workspace, `node <file>` wrappers and
// their relative imports and Playwright config, and the `pnpm --filter <package> <script>`
// commands those wrappers start. Entry matching mirrors devflow's contract (its
// scripts/lib/protect.mjs and glob.mjs).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parse } from "yaml";

const ALWAYS_PROTECTED = [".devflow/config.json"];

function canonical(path) {
  return posix
    .normalize(String(path).replaceAll("\\", "/"))
    .replace(/^(\.\/)+/, "")
    .toLowerCase();
}

const GLOB_TOKENS = { "**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]" };

/** `**` spans folders, `*` and `?` stay in one; a pattern without `/` matches at any depth. */
function globToRegExp(pattern) {
  const source = pattern
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => GLOB_TOKENS[part] ?? part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
    .join("");
  return new RegExp(pattern.includes("/") ? `^${source}$` : `^(?:.*/)?${source}$`);
}

function entryCovers(entry, target, field) {
  const hash = entry.indexOf("#");
  const file = hash < 0 ? entry : entry.slice(0, hash);
  if (!globToRegExp(canonical(file)).test(target)) {
    return false;
  }
  return hash < 0 || entry.slice(hash + 1) === field;
}

/** Whether `{ path, field? }` is covered: a whole-file entry, or the same field of that file. */
export function isProtected({ path, field }, entries) {
  const target = canonical(path);
  return [...ALWAYS_PROTECTED, ...entries].some((entry) => entryCovers(entry, target, field));
}

const inPackage = (dir, file) => posix.normalize(dir === "" ? file : `${dir}/${file}`);

/** Splits a shell command line into simple commands' word lists. */
function commandsIn(line) {
  return line
    .split(/&&|\|\||;|\n/)
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .filter((words) => words.length > 0);
}

/** `pnpm` subcommands that are not scripts of the package. */
const PNPM_BUILTINS = new Set(["install", "i", "exec", "dlx", "add", "remove", "update"]);

/** The package and script a `pnpm [--filter <name>] [run] <script>` command runs, if any. */
function pnpmScript(args, pkg, byName) {
  const filtered = args[0] === "--filter";
  const target = filtered ? byName.get(args[1]) : pkg;
  let words = filtered ? args.slice(2) : args;
  if (words[0] === "run") {
    words = words.slice(1);
  }
  const name = words[0];
  if (target === undefined || name === undefined || name.startsWith("-")) {
    return undefined;
  }
  return PNPM_BUILTINS.has(name) ? undefined : { target, name };
}

/** Walks commands and records every protection they need; see `requiredProtections`. */
class Walk {
  constructor(repo) {
    this.repo = repo;
    this.found = new Map();
    this.byName = new Map(repo.packages.map((p) => [p.name, p]));
    this.tools = {
      pnpm: (rest, pkg) => {
        const script = pnpmScript(rest, pkg, this.byName);
        if (script !== undefined) {
          this.script(script.target, script.name);
        }
      },
      node: (rest, pkg) => {
        if (rest[0] !== undefined && !rest[0].startsWith("-")) {
          this.require(inPackage(pkg.dir, rest[0]));
        }
      },
      turbo: (rest) => this.turbo(rest),
      biome: () => this.require("biome.json"),
      tsc: () => this.require("tsconfig.base.json"),
      vitest: (_rest, pkg) => {
        const config = inPackage(pkg.dir, "vitest.config.ts");
        if (this.repo.files.has(config)) {
          this.require(config);
        }
      },
      docker: (rest) => {
        if (rest[0] === "compose") {
          this.require("docker-compose.yml");
        }
      },
    };
  }

  /** Records a protection; true when it is new, so its own commands still need walking. */
  require(path, field) {
    const label = field === undefined ? path : `${path}#${field}`;
    if (this.found.has(label)) {
      return false;
    }
    this.found.set(label, { path, field, label });
    return true;
  }

  script(pkg, name) {
    const value = pkg.scripts?.[name];
    if (
      value !== undefined &&
      this.require(inPackage(pkg.dir, "package.json"), `scripts.${name}`)
    ) {
      this.run(value, pkg);
    }
  }

  turbo([subcommand, ...tasks]) {
    if (subcommand !== "run") {
      return;
    }
    this.require("turbo.json");
    for (const task of tasks.filter((word) => !word.startsWith("-"))) {
      for (const workspace of this.repo.packages.filter((p) => p.dir !== "")) {
        this.script(workspace, task);
      }
    }
  }

  run(line, pkg) {
    for (const [tool, ...rest] of commandsIn(line)) {
      this.tools[tool]?.(rest, pkg);
    }
  }
}

/**
 * Everything the repository's verification depends on, as `{ path, field?, label }`, in the
 * order found. `repo`: `{ config, packages: [{ dir, name, scripts }], ciCommands, files,
 * wrapperCommands }`; `files` holds the paths that exist, `wrapperCommands` the commands the
 * wrapper files start (found by `loadRepository`), all run from the repository root.
 */
export function requiredProtections(repo) {
  const walk = new Walk(repo);
  const rootPackage = repo.packages.find((p) => p.dir === "");
  const commands = [
    repo.config.gate ?? "",
    ...Object.values(repo.config.checks ?? {}).map((check) => check.command ?? ""),
    ...repo.ciCommands,
    ...repo.wrapperCommands,
  ];
  for (const command of rootPackage === undefined ? [] : commands) {
    walk.run(command, rootPackage);
  }
  return [...walk.found.values()];
}

/** The required protections the config's `protected` list misses, sorted by label. */
export function uncovered(repo) {
  const entries = repo.config.protected ?? [];
  return requiredProtections(repo)
    .filter((required) => !isProtected(required, entries))
    .sort((a, b) => a.label.localeCompare(b.label));
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function workspacePackages(root) {
  const packages = [{ dir: "", ...readJson(join(root, "package.json")) }];
  for (const group of ["apps", "packages"]) {
    for (const name of readdirSync(join(root, group))) {
      const file = join(root, group, name, "package.json");
      if (existsSync(file)) {
        packages.push({ dir: `${group}/${name}`, ...readJson(file) });
      }
    }
  }
  return packages;
}

function ciRunSteps(root) {
  const workflow = parse(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8"));
  return Object.values(workflow.jobs ?? {}).flatMap((job) =>
    (job.steps ?? []).map((step) => step.run).filter((run) => typeof run === "string"),
  );
}

/** What one wrapper file starts: `pnpm --filter` commands, relative imports, a Playwright config. */
function wrapperReach(root, path) {
  const text = readFileSync(join(root, path), "utf8");
  const dir = posix.dirname(path);
  const commands = [...text.matchAll(/pnpm --filter (@[\w./-]+) ([\w:-]+)/g)].map(
    (match) => `pnpm --filter ${match[1]} ${match[2]}`,
  );
  const files = [...text.matchAll(/from "(\.\.?\/[^"]+\.m?js)"/g)].map((match) =>
    posix.normalize(`${dir}/${match[1]}`),
  );
  if (/"playwright",\s*"test"/.test(text)) {
    files.push(posix.normalize(`${dir}/playwright.config.ts`));
  }
  return { commands, files };
}

/** Reads the repository at `root` into the shape `requiredProtections` takes. */
export function loadRepository(root) {
  const packages = workspacePackages(root);
  const files = new Set(
    packages
      .map((pkg) => inPackage(pkg.dir, "vitest.config.ts"))
      .filter((path) => existsSync(join(root, path))),
  );
  const repo = {
    config: readJson(join(root, ".devflow", "config.json")),
    packages,
    ciCommands: ciRunSteps(root),
    files,
    wrapperCommands: [],
  };
  // Wrapper files found by one walk may start further scripts and files: walk until nothing new.
  const seen = new Set();
  let frontier = requiredProtections(repo).map((r) => r.path);
  while (frontier.length > 0) {
    const next = [];
    for (const path of frontier) {
      if (!seen.has(path) && /\.(m?js|ts)$/.test(path) && existsSync(join(root, path))) {
        seen.add(path);
        const reach = wrapperReach(root, path);
        repo.wrapperCommands.push(...reach.commands, ...reach.files.map((file) => `node ${file}`));
        next.push(...reach.files);
      }
    }
    frontier = next;
  }
  return repo;
}
