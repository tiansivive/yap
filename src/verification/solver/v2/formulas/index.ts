// Formula transformation pipeline for the v2 solver.
// https://github.com/tiansivive/z-yap/blob/main/zettels/cdcl-t-solver.md

import type * as Horn from "../../../horn";
import type { IVL } from "../../ivl/types";
import { prepare } from "./prepare";
import { separate } from "./separate";
import { skolemize } from "./skolem";

export const run = (formula: IVL.Formula, assignment?: Horn.Assignment): Result => {
	const prepared = prepare(formula, assignment);
	const skolemized = skolemize(prepared);
	const separated = separate(skolemized);
	return { prepared, skolemized, ...separated };
};

export type Result = {
	prepared: IVL.Formula;
	skolemized: IVL.Formula;
	propositional: IVL.Formula;
	quantifiers: IVL.Formula[];
};

export { prepare, separate, skolemize };
