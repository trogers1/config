import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DaemonConfigUnreadableError,
  InvalidDaemonConfigError,
  RelativeDaemonConfigPathError,
  loadDaemonConfig,
  type DaemonConfig,
} from "../daemon/config";
import { thrownBy } from "./support/thrownBy";
import { minAuditSegmentBytes } from "../daemon/auditLog";
import {
  AskViewBudgetTooSmallError,
  defaultLimits,
  maxTimerDelayMs,
  PendingAsksCapsError,
  reservedSessionViewBytes,
  sessionViewAllowanceBytes,
  type Limits,
} from "../daemon/limits";
import { profileSourceRevision } from "../modules/core.lib";
import { maxFrameBytes, maxStartupCwdLength } from "../modules/protocol.lib";
import { sessionView } from "./support/protocolSamples";
import { defaultStateRoot, guardLayoutNames } from "../modules/guardLayout";

// `daemon.json` is loaded from a real file, as the daemon loads it.

let directory: string;

beforeEach(() => {
  directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-config-")),
  );
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

const home = "/Users/example";
const stateRoot = defaultStateRoot({ home });
const approverPath = "/Applications/PiGuard.app/Contents/MacOS/PiGuard";
const validConfig = {
  version: 1,
  mode: "cooperative",
  stateRoot,
  home,
  approvers: [{ executablePath: approverPath }],
  guardExecPath: "/Applications/PiGuard.app/Contents/Helpers/guard-exec",
} satisfies Omit<DaemonConfig, "limits">;

/** The valid config with one key removed, so the rest stays derived. */
function withoutKey({ key }: { readonly key: keyof typeof validConfig }) {
  return Object.fromEntries(
    Object.entries(validConfig).filter(([name]) => name !== key),
  );
}

function writeConfig({ config }: { readonly config: unknown }): string {
  const configPath = path.join(directory, guardLayoutNames.daemonConfig);
  fs.writeFileSync(configPath, JSON.stringify(config));
  return configPath;
}

describe("daemon config", () => {
  it("loads a valid config with the default limits", () => {
    const configPath = writeConfig({ config: validConfig });
    const expected = {
      ...validConfig,
      limits: defaultLimits,
    } satisfies DaemonConfig;
    expect(loadDaemonConfig({ configPath })).toEqual(expected);
  });

  it.each([
    { label: "no", config: withoutKey({ key: "guardExecPath" }) },
    {
      label: "a relative",
      config: { ...validConfig, guardExecPath: "guard-exec" },
    },
  ])("refuses $label guardExecPath by name", ({ config }) => {
    const configPath = writeConfig({ config });
    const error = thrownBy({ run: () => loadDaemonConfig({ configPath }) });
    expect(error).toBeInstanceOf(InvalidDaemonConfigError);
    expect(String(error)).toContain("guardExecPath");
  });

  it("accepts the dev mode and no approvers", () => {
    const configPath = writeConfig({
      config: { ...validConfig, mode: "dev", approvers: [] },
    });
    expect(loadDaemonConfig({ configPath })).toMatchObject({
      mode: "dev",
      approvers: [],
    });
  });

  it("overrides only the limits it names", () => {
    const requestConnections = 3;
    const configPath = writeConfig({
      config: { ...validConfig, limits: { requestConnections } },
    });
    expect(loadDaemonConfig({ configPath }).limits).toEqual({
      ...defaultLimits,
      requestConnections,
    });
  });

  // A default the schema would refuse (such as 0) fails this, because the
  // defaults are not checked against the schema anywhere else.
  it("loads a config that names every default limit", () => {
    const configPath = writeConfig({
      config: { ...validConfig, limits: defaultLimits },
    });
    expect(loadDaemonConfig({ configPath }).limits).toEqual(defaultLimits);
  });

  it.each([
    "handshakeTimeoutMs",
    "sandboxCheckTimeoutMs",
    "sandboxRecheckIntervalMs",
  ] as const satisfies readonly (keyof Limits)[])(
    "refuses, by name, a %s longer than a timer can wait",
    (limit) => {
      const configWith = (delay: number) =>
        writeConfig({ config: { ...validConfig, limits: { [limit]: delay } } });
      const longest = configWith(maxTimerDelayMs);
      expect(loadDaemonConfig({ configPath: longest }).limits[limit]).toBe(
        maxTimerDelayMs,
      );
      const configPath = configWith(maxTimerDelayMs + 1);
      const error = thrownBy({ run: () => loadDaemonConfig({ configPath }) });
      expect(error).toBeInstanceOf(InvalidDaemonConfigError);
      expect(String(error)).toContain(limit);
    },
  );

  it("overrides execTicketTtlMs", () => {
    const execTicketTtlMs = 1;
    const configPath = writeConfig({
      config: { ...validConfig, limits: { execTicketTtlMs } },
    });
    expect(loadDaemonConfig({ configPath }).limits).toEqual({
      ...defaultLimits,
      execTicketTtlMs,
    });
  });

  it("overrides pendingAsksPerSession up to the lineage cap", () => {
    const pendingAsksPerSession = defaultLimits.pendingAsksPerLineage;
    const configPath = writeConfig({
      config: { ...validConfig, limits: { pendingAsksPerSession } },
    });
    expect(loadDaemonConfig({ configPath }).limits).toEqual({
      ...defaultLimits,
      pendingAsksPerSession,
    });
  });

  it("refuses a per-session ASK cap whose share leaves no room for one ASK view", () => {
    const configPath = writeConfig({
      config: { ...validConfig, limits: { pendingAsksPerSession: 1 } },
    });
    const error = thrownBy({ run: () => loadDaemonConfig({ configPath }) });
    expect(error).toBeInstanceOf(InvalidDaemonConfigError);
    const budgetError: unknown = expect.any(AskViewBudgetTooSmallError);
    expect(error).toHaveProperty("cause", budgetError);
  });

  it("allows a session whose root is maxStartupCwdLength long within the default allowance, with the longest profile name", () => {
    const view = {
      ...sessionView,
      sessionId: randomUUID(),
      parentSessionId: randomUUID(),
      root: path.sep.repeat(maxStartupCwdLength),
      revisions: {
        ...sessionView.revisions,
        policy: profileSourceRevision({ source: undefined }),
      },
    };
    expect(reservedSessionViewBytes({ view })).toBeLessThanOrEqual(
      sessionViewAllowanceBytes,
    );
  });

  it("overrides pendingAsksTotal above the per-lineage cap", () => {
    const pendingAsksTotal = defaultLimits.pendingAsksPerLineage + 1;
    const configPath = writeConfig({
      config: { ...validConfig, limits: { pendingAsksTotal } },
    });
    expect(loadDaemonConfig({ configPath }).limits).toEqual({
      ...defaultLimits,
      pendingAsksTotal,
    });
  });

  it("refuses a total ASK cap below the per-session cap", () => {
    const { pendingAsksPerSession } = defaultLimits;
    const configPath = writeConfig({
      config: {
        ...validConfig,
        limits: {
          pendingAsksPerSession,
          pendingAsksTotal: pendingAsksPerSession - 1,
        },
      },
    });
    const error = thrownBy({ run: () => loadDaemonConfig({ configPath }) });
    expect(error).toBeInstanceOf(InvalidDaemonConfigError);
    const capsError: unknown = expect.any(PendingAsksCapsError);
    expect(error).toHaveProperty("cause", capsError);
  });

  it("overrides pendingAsksPerLineage anywhere from the per-session cap to the total", () => {
    for (const pendingAsksPerLineage of [
      defaultLimits.pendingAsksPerSession,
      defaultLimits.pendingAsksTotal,
    ]) {
      const configPath = writeConfig({
        config: { ...validConfig, limits: { pendingAsksPerLineage } },
      });
      expect(loadDaemonConfig({ configPath }).limits).toEqual({
        ...defaultLimits,
        pendingAsksPerLineage,
      });
    }
  });

  it.each([
    {
      label: "a lineage cap below the per-session cap",
      limits: {
        pendingAsksPerLineage: defaultLimits.pendingAsksPerSession - 1,
      },
    },
    {
      label: "a total cap below the lineage cap",
      limits: { pendingAsksTotal: defaultLimits.pendingAsksPerLineage - 1 },
    },
  ])("refuses $label", ({ limits }) => {
    const configPath = writeConfig({ config: { ...validConfig, limits } });
    const error = thrownBy({ run: () => loadDaemonConfig({ configPath }) });
    expect(error).toBeInstanceOf(InvalidDaemonConfigError);
    const capsError: unknown = expect.any(PendingAsksCapsError);
    expect(error).toHaveProperty("cause", capsError);
  });

  it("refuses request connections whose session allowances leave no room for one ASK view", () => {
    // Every session's allowance together fills the frame.
    const requestConnections = Math.floor(
      maxFrameBytes / sessionViewAllowanceBytes,
    );
    const configPath = writeConfig({
      config: { ...validConfig, limits: { requestConnections } },
    });
    const error = thrownBy({ run: () => loadDaemonConfig({ configPath }) });
    expect(error).toBeInstanceOf(InvalidDaemonConfigError);
    const budgetError: unknown = expect.any(AskViewBudgetTooSmallError);
    expect(error).toHaveProperty("cause", budgetError);
  });

  it.each(Object.keys(defaultLimits))("refuses %s of zero", (limit) => {
    const configPath = writeConfig({
      config: { ...validConfig, limits: { [limit]: 0 } },
    });
    expect(() => loadDaemonConfig({ configPath })).toThrow(
      InvalidDaemonConfigError,
    );
  });

  it("refuses a relative config path", () => {
    expect(() =>
      loadDaemonConfig({ configPath: guardLayoutNames.daemonConfig }),
    ).toThrow(RelativeDaemonConfigPathError);
  });

  it("refuses a config file that does not exist", () => {
    expect(() =>
      loadDaemonConfig({
        configPath: path.join(directory, guardLayoutNames.daemonConfig),
      }),
    ).toThrow(DaemonConfigUnreadableError);
  });

  it("refuses a file that is not JSON", () => {
    const configPath = path.join(directory, guardLayoutNames.daemonConfig);
    fs.writeFileSync(configPath, "{ not json");
    expect(() => loadDaemonConfig({ configPath })).toThrow(
      InvalidDaemonConfigError,
    );
  });

  const invalidConfigs = [
    {
      label: "an unknown top-level key",
      config: { ...validConfig, socketPath: "/tmp/request.sock" },
    },
    { label: "an unknown mode", config: { ...validConfig, mode: "root" } },
    { label: "another version", config: { ...validConfig, version: 2 } },
    {
      label: "a relative state root",
      config: { ...validConfig, stateRoot: "PiGuard" },
    },
    {
      label: "no home",
      config: withoutKey({ key: "home" }),
    },
    { label: "a relative home", config: { ...validConfig, home: "example" } },
    {
      label: "a relative approver path",
      config: { ...validConfig, approvers: [{ executablePath: "PiGuard" }] },
    },
    {
      label: "an approver with an unknown key",
      config: {
        ...validConfig,
        approvers: [{ executablePath: approverPath, cdhash: "abc" }],
      },
    },
    {
      label: "no approvers list",
      config: withoutKey({ key: "approvers" }),
    },
    {
      label: "an unknown limit",
      config: { ...validConfig, limits: { fastMode: 1 } },
    },
    {
      label: "an audit segment smaller than the audit log's minimum",
      config: {
        ...validConfig,
        limits: { auditSegmentBytes: minAuditSegmentBytes - 1 },
      },
    },
    {
      label: "a limit of zero",
      config: { ...validConfig, limits: { requestConnections: 0 } },
    },
    {
      label: "a fractional limit",
      config: { ...validConfig, limits: { handshakeTimeoutMs: 1.5 } },
    },
    {
      label: "a limit that is not a number",
      config: { ...validConfig, limits: { approverConnections: "4" } },
    },
    { label: "a non-object config", config: [validConfig] },
  ];

  it.each(invalidConfigs)("refuses $label", ({ config }) => {
    const configPath = writeConfig({ config });
    expect(() => loadDaemonConfig({ configPath })).toThrow(
      InvalidDaemonConfigError,
    );
  });
});
