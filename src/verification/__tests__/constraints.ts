import * as Eff from "@yap/utils/effects";
import type * as Horn from "../horn";
import * as Simplify from "../solver/ivl/simplify";

export function simplify(clause: Horn.Constraint) {
	const [result] = Eff.run(() => Simplify.implication(clause), []);
	return result;
}
