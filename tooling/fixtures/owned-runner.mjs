// A stand-in for apps/e2e/run.mjs: owns a nested tree through process-tree.mjs and, on a
// termination signal, stops that tree before it exits, the way run.mjs does before its cleanup.
import { join } from "node:path";
import { handleTermination, startOwned } from "../../apps/e2e/process-tree.mjs";

const [out] = process.argv.slice(2);
const owned = startOwned(process.execPath, [join(import.meta.dirname, "nested-tree.mjs"), out], {
  env: process.env,
});
handleTermination(async () => {
  await owned.stop();
});
await owned.exited;
