import * as Eff from "@yap/utils/effects";
import * as RM from "fp-ts/ReadonlyMap";
import * as Horn from "../horn";
import { Build, type IVL } from "../solver/ivl";
import { empty, extend, type Hypothesis } from "../solver/ivl/context";
import * as Simplify from "../solver/ivl/simplify";

export function context(...entries: Hypothesis[]) {
	return contextAt(0, ...entries);
}

export function contextAt(level: number, ...entries: Hypothesis[]) {
	return entries.reduce((scope, entry) => extend(scope, entry, () => level), empty);
}

export function local(name: string, level: number, premise?: IVL.Formula, sort: IVL.Sort = Build.Int): Hypothesis {
	return { binding: { tag: "Local", binder: { name, sort }, level }, premise };
}

export function witness(name: string, premise?: IVL.Formula, sort: IVL.Sort = Build.Int): Hypothesis {
	return { binding: { tag: "Witness", binder: { name, sort } }, premise };
}

export function hole(kappa: IVL.Kappa, arg: IVL.Term) {
	return Build.atom("=", Build.hole(kappa, arg), Build.bool(true));
}

export function simplify(clause: Horn.Constraint) {
	const [result] = Eff.run(() => Simplify.implication(clause), [Simplify.env.handlers(RM.empty)]);
	return result;
}

export function solve(clauses: readonly Horn.Constraint[]) {
	const [assignment] = Eff.run(() => Horn.solve(clauses), []);
	return assignment;
}
