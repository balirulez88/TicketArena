// Preloaded into every web process of the load-test stack (`NODE_OPTIONS=--import`, see
// infra/load/compose.yaml); load-test tooling only, never part of the web app or its image.
//
// 1. Event-loop delay: one JSON line per process every 5 s, the measured cause behind a queue
//    call's SERVICE_UNAVAILABLE when Redis itself is idle (a command whose reply waits behind a
//    busy loop outruns the 1 s command timeout). `log-summary.mjs` folds the lines into one.
// 2. The booking counters' REST endpoint on localhost: `parseServerEnv` accepts plain http only to
//    localhost, and several web processes cannot share one network namespace, so each forwards
//    127.0.0.1:8079 to the stack's one `web-metrics` service.
import { createConnection, createServer } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";

const SAMPLE_MS = 5_000;
const NS_PER_MS = 1e6;

const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();
setInterval(() => {
  const line = {
    level: 30,
    time: Date.now(),
    pid: process.pid,
    name: "event-loop",
    msg: "event loop delay",
    p50Ms: Math.round(histogram.percentile(50) / NS_PER_MS),
    p99Ms: Math.round(histogram.percentile(99) / NS_PER_MS),
    maxMs: Math.round(histogram.max / NS_PER_MS),
  };
  histogram.reset();
  process.stdout.write(`${JSON.stringify(line)}\n`);
}, SAMPLE_MS).unref();

const forwarder = createServer((client) => {
  const upstream = createConnection({ host: "web-metrics", port: 80 });
  client.pipe(upstream).pipe(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
});
// A child process of `next start`, if any, inherits NODE_OPTIONS: the first one listening wins.
forwarder.on("error", () => forwarder.close());
forwarder.listen(8079, "127.0.0.1");
forwarder.unref();
