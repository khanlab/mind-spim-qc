/** The run model of browserlink with spimprep's step weights. */
import { newModel as newGenericModel, type RunModel as GenericRunModel } from "browserlink";
import type { RunView } from "./helper";

export { applyEvent, describeQc, describeQueue, describeRun, formatSeconds, isActive, mergeView } from "browserlink";
export type RunModel = GenericRunModel<RunView>;

/** Share of a whole run per step (spimprep_core/serve/runs.py STEP_WEIGHTS). */
export const STEP_WEIGHTS: Record<string, number> = { import: 0.41, flatfield: 0.12, register: 0.17, fuse: 0.27, qc: 0.03 };

export const newModel = (view: RunView): RunModel => newGenericModel(view, { weights: STEP_WEIGHTS });
