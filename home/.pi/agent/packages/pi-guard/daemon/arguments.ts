/** The only flag the daemon takes. */
export const configFlag = "--config";

/** The command line is not exactly `--config <path>`. */
export class DaemonUsageError extends Error {
  constructor() {
    super(`Usage: daemon/main.ts ${configFlag} <absolute path to daemon.json>`);
    this.name = "DaemonUsageError";
  }
}

/** The config path from the daemon's arguments (after the entry point). */
export function configPathFrom({
  args,
}: {
  readonly args: readonly string[];
}): string {
  const [flag, configPath, ...extra] = args;
  if (flag !== configFlag || configPath === undefined || extra.length > 0)
    throw new DaemonUsageError();
  return configPath;
}
