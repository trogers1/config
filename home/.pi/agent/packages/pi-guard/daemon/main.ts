import { processInfo } from "../modules/peerIdentity";
import { configPathFrom } from "./arguments";
import { loadDaemonConfig } from "./config";
import { writeFatalEvent, writeReadyEvent } from "./log";
import { startDaemon } from "./server";

// The daemon's entry point: `main.ts --config <absolute path to daemon.json>`.
// It prints one `ready` line on stdout once both sockets are bound, runs
// until SIGTERM or SIGINT, and exits 0 after removing its sockets. Any
// failure prints a `fatal` line on stderr and exits non-zero.

async function main(): Promise<void> {
  const configPath = configPathFrom({ args: process.argv.slice(2) });
  const config = loadDaemonConfig({ configPath });
  // Load the peer identity addon now, so a missing or mismatched build fails
  // the start instead of the first connection.
  processInfo({ pid: process.pid });
  const daemon = await startDaemon({ config });
  const stop = () => {
    daemon.close().then(
      () => process.exit(0),
      (error: unknown) => {
        writeFatalEvent({ error });
        process.exit(1);
      },
    );
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  writeReadyEvent({
    event: {
      event: "ready",
      epoch: daemon.epoch,
      requestSocket: daemon.requestSocket,
      adminSocket: daemon.adminSocket,
    },
  });
}

main().catch((error: unknown) => {
  writeFatalEvent({ error });
  process.exitCode = 1;
});
