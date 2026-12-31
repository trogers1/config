import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  RelativeGuardPathError,
  defaultStateRoot,
  guardLayoutFor,
  guardLayoutNames,
  guardProtectedPaths,
} from "../modules/guardLayout";

// D26: the layout under the state root. Expected paths are written out here,
// independently of the module's own path joins.

const home = "/Users/example";
const installedRoot = "/Users/example/Library/Application Support/PiGuard";

describe("guard layout", () => {
  it("places the installed state root under the home directory", () => {
    expect(defaultStateRoot({ home })).toBe(installedRoot);
  });

  it("derives the run directory, both sockets, the config and the store, state and audit paths from the root", () => {
    expect(guardLayoutFor({ stateRoot: installedRoot })).toEqual({
      stateRoot: installedRoot,
      runDirectory: `${installedRoot}/run`,
      requestSocket: `${installedRoot}/run/request.sock`,
      adminSocket: `${installedRoot}/run/admin.sock`,
      daemonConfig: `${installedRoot}/daemon.json`,
      storeDirectory: `${installedRoot}/store`,
      profilesFile: `${installedRoot}/store/profiles.jsonc`,
      profilesBackup: `${installedRoot}/store/profiles.jsonc.bak`,
      promptsDirectory: `${installedRoot}/store/prompts`,
      stateDirectory: `${installedRoot}/state`,
      storeManifest: `${installedRoot}/state/store.json`,
      promptIndex: `${installedRoot}/state/prompts.json`,
      auditDirectory: `${installedRoot}/audit`,
    });
  });

  it("protects the state root, which contains every layout path", () => {
    expect(guardProtectedPaths({ stateRoot: installedRoot })).toEqual([
      installedRoot,
    ]);
  });

  it("refuses to protect a relative state root", () => {
    expect(() => guardProtectedPaths({ stateRoot: "PiGuard" })).toThrow(
      RelativeGuardPathError,
    );
  });

  it("names each file the way the layout tables do", () => {
    const layout = guardLayoutFor({ stateRoot: installedRoot });
    expect(path.basename(layout.requestSocket)).toBe(
      guardLayoutNames.requestSocket,
    );
    expect(path.basename(layout.adminSocket)).toBe(
      guardLayoutNames.adminSocket,
    );
    expect(path.basename(layout.daemonConfig)).toBe(
      guardLayoutNames.daemonConfig,
    );
  });

  it("refuses a relative state root", () => {
    expect(() => guardLayoutFor({ stateRoot: "PiGuard" })).toThrow(
      RelativeGuardPathError,
    );
  });

  it("refuses a relative home directory", () => {
    expect(() => defaultStateRoot({ home: "example" })).toThrow(
      RelativeGuardPathError,
    );
  });
});
