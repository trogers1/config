import { describe, expect, it } from "vitest";
import {
  baseEnvironment,
  execSpecFor,
  localBindingEnvironment,
  type ExecPolicy,
} from "../modules/core.lib";
import { PolicySchemaValidationError } from "../modules/policyHelpers";
import { execSpec } from "./support/protocolSamples";
import { thrownBy } from "./support/thrownBy";

// The core builds an ExecSpec from policy and the daemon's run context, and
// refuses to build one that guard-exec would refuse: a bad input throws here
// rather than reaching it. Inputs derive from the protocol's valid sample.
const policy = {
  network: execSpec.network.mode,
  allowLocalBinding: execSpec.network.allowLocalBinding,
  allowAppleEvents: execSpec.allowAppleEvents,
  allowMachLookup: execSpec.allowMachLookup,
  filesystem: execSpec.filesystem,
} satisfies ExecPolicy;
const run = {
  argv: execSpec.argv,
  cwd: execSpec.cwd,
  sessionRoot: execSpec.sessionRoot,
  home: execSpec.home,
  logTag: execSpec.logTag,
  scratchDirectory: execSpec.env.TMPDIR,
  inheritedJavaToolOptions: undefined,
};

describe("execSpecFor", () => {
  it("builds the sample's spec from its own inputs", () => {
    expect(execSpecFor({ policy, ...run })).toEqual(execSpec);
  });

  it("refuses an unnormalized home", () => {
    const error = thrownBy({
      run: () => execSpecFor({ policy, ...run, home: `${run.home}/` }),
    });
    expect(error).toBeInstanceOf(PolicySchemaValidationError);
    expect(error).toMatchObject({ instancePath: "/home" });
  });

  it("refuses a Mach service prefix", () => {
    const error = thrownBy({
      run: () =>
        execSpecFor({
          policy: { ...policy, allowMachLookup: ["com.example.*"] },
          ...run,
        }),
    });
    expect(error).toBeInstanceOf(PolicySchemaValidationError);
    expect(error).toMatchObject({ instancePath: "/allowMachLookup/0" });
  });

  it("refuses a relative scratch directory", () => {
    const error = thrownBy({
      run: () => execSpecFor({ policy, ...run, scratchDirectory: "tmp" }),
    });
    expect(error).toBeInstanceOf(PolicySchemaValidationError);
    expect(String(error)).toContain("Invalid scratch directory");
  });

  it("gives a denied network with local binding the IPv4 flag", () => {
    const spec = execSpecFor({
      policy: { ...policy, network: "deny", allowLocalBinding: true },
      ...run,
    });
    expect(spec.env).toEqual(
      localBindingEnvironment({
        scratchDirectory: run.scratchDirectory,
        inheritedJavaToolOptions: undefined,
      }),
    );
  });

  it("drops inherited JAVA_TOOL_OPTIONS for an allowed network with local binding", () => {
    const spec = execSpecFor({
      policy: { ...policy, network: "allow", allowLocalBinding: true },
      ...run,
      inheritedJavaToolOptions: "-Xmx1g",
    });
    expect(spec.env).toEqual(
      baseEnvironment({ scratchDirectory: run.scratchDirectory }),
    );
  });
});
