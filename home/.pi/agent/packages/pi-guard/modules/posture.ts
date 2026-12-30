import { Type, type Static } from "typebox";
import type { ProfileColor } from "./policyHelpers";

/**
 * A session posture resolves the ASKs left after profile composition:
 * `deny` refuses every one without prompting (autopilot), `allow` approves
 * every one. Composition still decides everything else, including any
 * allow or deny produced by profile transforms.
 */
export const postureSchema = Type.Union([
  Type.Literal("deny"),
  Type.Literal("allow"),
]);
export type Posture = Static<typeof postureSchema>;
export const postureNames = postureSchema.anyOf.map(
  (schema) => schema.const,
) satisfies readonly Posture[];

/**
 * Reads the session posture when a decision is made, not when evaluation
 * starts, so a `/posture` change during earlier awaits still applies.
 */
export type PostureReader = () => Posture | undefined;

/** Launch-time posture. Subagent launchers forward it to children. */
export const postureEnvironmentVariable = "PI_GUARD_POSTURE";

/** Spelling that clears a posture so remaining ASKs prompt again. */
export const postureOff = "off";

/** Every `/posture` choice, in picker and completion order. */
export const postureChoiceNames = [...postureNames, postureOff] as const;
type PostureChoice = (typeof postureChoiceNames)[number];

/** How each `/posture` choice is presented in the picker. */
export const postureChoices = {
  deny: {
    emoji: "🛡️",
    color: "green",
    description:
      "Refuse every remaining permission request without prompting (autopilot).",
  },
  allow: {
    emoji: "⚠️",
    color: "red",
    description:
      "Approve every remaining permission request without prompting.",
  },
  off: {
    emoji: "💬",
    color: undefined,
    description: "Prompt for every remaining permission request.",
  },
} as const satisfies Record<
  PostureChoice,
  {
    readonly emoji: string;
    readonly color: ProfileColor | undefined;
    readonly description: string;
  }
>;

class InvalidPostureError extends Error {
  constructor({ value }: { readonly value: string }) {
    super(
      `Invalid ${postureEnvironmentVariable} '${value}'. Use ${postureChoiceNames.join(", ")}.`,
    );
    this.name = "InvalidPostureError";
  }
}

/** Strictest first: `null` (no posture) prompts, so it sits between the two. */
const postureStrictness: readonly (Posture | null)[] = ["deny", null, "allow"];

/**
 * The stricter of two session postures, where `null` is no posture. A child
 * session never loosens its parent's posture (D14).
 */
export function stricterPosture({
  a,
  b,
}: {
  readonly a: Posture | null;
  readonly b: Posture | null;
}): Posture | null {
  return postureStrictness.indexOf(a) <= postureStrictness.indexOf(b) ? a : b;
}

/** Parse a posture spelling; empty or `off` means no posture. */
export function parsePosture({
  value,
}: {
  readonly value: string | undefined;
}): Posture | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === postureOff) return undefined;
  const posture = postureNames.find((name) => name === trimmed);
  if (!posture) throw new InvalidPostureError({ value: trimmed });
  return posture;
}
