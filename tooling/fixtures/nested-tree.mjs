// A process tree like the E2E suite's (pnpm -> Playwright -> web server): this process starts a
// grandchild that listens on a TCP port, then both run until killed. The grandchild writes
// `<child pid> <grandchild pid> <port>` to the file named by the first argument.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";

const [out, role, parent] = process.argv.slice(2);
if (role === "grandchild") {
  const server = createServer();
  server.listen(0, () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    writeFileSync(out, `${parent} ${process.pid} ${port}`);
  });
} else {
  spawn(process.execPath, [process.argv[1], out, "grandchild", String(process.pid)], {
    stdio: "ignore",
  });
  setInterval(() => undefined, 1000);
}
