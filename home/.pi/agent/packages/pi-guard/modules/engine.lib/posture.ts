import { ansi } from "../core.lib/index";
import { parsePosture, type Posture } from "../posture";
import type { SessionHost } from "./types";

type PostureState =
  { readonly posture: Posture | undefined } | { readonly error: Error };

/**
 * The session posture. `current()` is the one place an evaluation learns it.
 * An invalid launch posture must not stop Guard from loading (that would
 * leave tools unguarded), so the parse error is kept and `current()`
 * rethrows it on every call.
 */
export type SessionPosture = {
  /** Throws the launch parse error, if there was one. */
  readonly current: () => Posture | undefined;
  /** The launch parse error, until a valid `set` replaces it. */
  error(): Error | undefined;
  /** Bumped by every `set`; prompts compare it to detect stale answers. */
  revision(): number;
  /** Parses and publishes through the host. Throws on an invalid value. */
  set(options: { readonly value: string }): void;
  /** The posture part of the status line, with its leading separator. */
  statusSuffix(): string;
  /** What `/posture` reports. */
  describe(): string;
};

export function createSessionPosture({
  initial,
  host,
}: {
  /** The raw launch value; parsed here. */
  readonly initial: string | undefined;
  readonly host: SessionHost;
}): SessionPosture {
  let state: PostureState = (() => {
    try {
      return { posture: parsePosture({ value: initial }) };
    } catch (error) {
      return {
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
  })();
  let revision = 0;

  return {
    current: () => {
      if ("error" in state) throw state.error;
      return state.posture;
    },
    error: () => ("error" in state ? state.error : undefined),
    revision: () => revision,
    set: ({ value }) => {
      const posture = parsePosture({ value });
      state = { posture };
      revision += 1;
      // Subagent launchers forward this variable to child sessions.
      host.publishPosture({ posture });
    },
    statusSuffix: () => {
      if ("error" in state) return ` · ${ansi.red("posture: invalid")}`;
      if (state.posture === "deny") return ` · ${ansi.green("posture: deny")}`;
      if (state.posture === "allow") return ` · ${ansi.red("posture: allow")}`;
      return "";
    },
    describe: () =>
      "error" in state
        ? state.error.message
        : state.posture === undefined
          ? "No posture: permission requests left after profile composition prompt."
          : `Posture: ${state.posture}. Permission requests left after profile composition resolve to ${state.posture} without prompting.`,
  };
}
