import * as Eff from "@yap/utils/effects";
import * as RM from "fp-ts/ReadonlyMap";
import * as Horn from "../horn";
import { Build, type IVL } from "../solver/ivl";
import type { Binding } from "../solver/ivl/scope";
import * as Simplify from "../solver/ivl/simplify";

export function witness(name: string, sort: IVL.Sort = Build.Int): Binding {
	return { tag: "Witness", binder: { name, sort } };
}

export function simplify(clause: Horn.Constraint) {
	const [result] = Eff.run(() => Simplify.implication(clause), [Simplify.env.handlers(RM.empty)]);
	return result;
}

export function solve(clauses: readonly Horn.Constraint[]) {
	const [assignment] = Eff.run(() => Horn.solve(clauses), []);
	return assignment;
}
