import { builtinPolicyConfig } from "./profiles.lib";
import { piRuntimeInputs } from "./piRuntimeInputs";

export {
  builtinCompositionChain,
  builtinCompositionChains,
} from "./profiles.lib";

/** The shipped profiles, built for this Pi process's runtime inputs. */
export const policyConfig = builtinPolicyConfig({ runtime: piRuntimeInputs });
