/**
 * Pins that the daemon can translate sandbox policy through the core entry
 * alone: this file imports nothing but `modules/core.lib/index.ts` (and Node),
 * as daemon code may (dependency-cruiser's `daemon-allowed-imports`).
 * `sandbox.translation.test.ts` covers the translation rules themselves.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { translatePolicy } from "../modules/core.lib";
import { piRuntimeInputs } from "../modules/piRuntimeInputs";

type Policy = Parameters<typeof translatePolicy>[0]["policy"];

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-core-policy-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const workspace = path.join(root, "workspace");
const sibling = path.join(root, "sibling");
const profileName = "daemon-translated";
const { guardPaths } = piRuntimeInputs({});

function policyWith({
  writePaths,
  sandbox,
}: {
  readonly writePaths: Policy["writePaths"];
  readonly sandbox: Policy["sandbox"];
}): Policy {
  return {
    tools: { bash: [] },
    readPaths: [{ pattern: "**", decision: "allow" }],
    writePaths,
    sandbox,
  };
}

describe("translatePolicy through the core entry", () => {
  it("clips a deny that contains the workspace to the opened roots outside it", () => {
    const result = translatePolicy({
      policy: policyWith({
        writePaths: [
          { pattern: "**", decision: "allow" },
          { pattern: sibling, decision: "allow" },
          // The parent of the workspace: refers outside it, not to its files.
          { pattern: "../**", decision: "deny" },
        ],
        sandbox: { network: "deny" },
      }),
      profileName,
      workingDirectory: workspace,
      home: os.homedir(),
      guardPaths,
    });

    if (result.kind !== "active")
      throw new Error(`expected an active sandbox, got ${result.kind}`);
    const { filesystem } = result.spec;
    expect(filesystem.writeAllowRoots).toContain(workspace);
    expect(filesystem.writeAllowRoots).toContain(sibling);
    // The deny survives only where the sandbox opened a root outside the
    // workspace; it never closes the workspace or its parent.
    expect(filesystem.writeDenyRoots).toEqual([sibling]);
    expect(result.report.untranslatedAllows).toEqual([
      expect.objectContaining({ pattern: sibling }),
    ]);
  });

  it("is unavailable, with a coverage report, for a restriction it cannot represent", () => {
    const unrepresentable = " ";
    const result = translatePolicy({
      policy: policyWith({
        writePaths: [{ pattern: "**", decision: "allow" }],
        sandbox: { network: "deny", extraDenyWritePaths: [unrepresentable] },
      }),
      profileName,
      workingDirectory: workspace,
      home: os.homedir(),
      guardPaths,
    });

    if (result.kind !== "unavailable")
      throw new Error(`expected unavailable, got ${result.kind}`);
    expect(result.reason).toContain(profileName);
    expect(result.report.uncoveredRestrictions).toEqual([
      expect.objectContaining({ pattern: unrepresentable, source: "sandbox" }),
    ]);
  });
});
