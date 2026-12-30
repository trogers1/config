import type { BashOperations } from "@earendil-works/pi-coding-agent";
import type { CoverageReport, SandboxSpec } from "../core.lib";
import type {
  SandboxResolution as EngineSandboxResolution,
  SandboxResolveInputs,
} from "../engine.lib";

/** The engine's resolve request; the engine owns its shape. */
export type SandboxState = SandboxResolveInputs;

export type PreparedSandbox = {
  backend: "macos" | "linux" | "fake";
  report: CoverageReport;
  operations: BashOperations;
  denialSignatures: RegExp[];
  dispose?: () => Promise<void> | void;
};

/**
 * The engine's resolution with this backend's prepared sandbox. The
 * engine's type parameter bound also checks that PreparedSandbox carries
 * what the engine reads.
 */
export type SandboxResolution = EngineSandboxResolution<PreparedSandbox>;

export type SandboxBackendProbe = {
  supported: boolean;
  reason?: string;
};

export interface SandboxBackend {
  probe(): Promise<SandboxBackendProbe>;
  prepare(spec: SandboxSpec): Promise<PreparedSandbox>;
  dispose(): Promise<void>;
}
