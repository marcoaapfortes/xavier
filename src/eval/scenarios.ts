import type { Scenario } from "./harness-types.js";
import { CONTINUITY_SCENARIOS } from "./scenarios-continuity.js";
import { CORE_REVIEW_SCENARIOS } from "./scenarios-core.js";

export const CORE_SCENARIOS: Scenario[] = [...CORE_REVIEW_SCENARIOS, ...CONTINUITY_SCENARIOS];

export { GARDENER_SCENARIOS } from "./scenarios-gardener.js";
export { PROACTIVE_SCENARIOS } from "./scenarios-proactive.js";
export { SIGNAL_SCENARIOS } from "./scenarios-signals.js";
