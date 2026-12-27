import * as Eff from "@yap/utils/effects";
import * as Horn from "../horn";
import * as Simplify from "../solver/ivl/simplify";

export function simplify(clause: Horn.Constraint) {
	const [result] = Eff.run(() => Simplify.implication(clause), []);
	return result;
}

export function solve(clauses: readonly Horn.Constraint[]) {
	const [assignment] = Eff.run(() => Horn.solve(clauses), []);
	return assignment;
}
