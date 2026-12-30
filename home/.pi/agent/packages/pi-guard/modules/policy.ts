import { builtinPolicyConfig } from "./profiles.lib";
import { piRuntimeInputs } from "./piRuntimeInputs";

export {
  builtinCompositionChain,
  builtinCompositionChains,
} from "./profiles.lib";

/**
 * The shipped profiles, built for this Pi process's runtime inputs when
 * this module loads. Guard's extension builds its own catalog from the
 * inputs it reads at load, which in Pi are the same.
 */
export const policyConfig = builtinPolicyConfig({
  runtime: piRuntimeInputs({}),
});
