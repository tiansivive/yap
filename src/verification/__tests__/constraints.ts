import { isMatching } from "ts-pattern";
import * as Horn from "../horn";
import { Build, type IVL } from "../solver/ivl";
import { constraints, empty, extend, fact, Positive, type Constraint, type Context, type Hypothesis } from "../solver/ivl/context";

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

export function calls(goals: readonly Constraint[]) {
	return goals.flatMap(({ context, goal: { formula } }) => (isMatching(Positive, formula) ? [{ hole: formula.args[0], context }] : []));
}

type Case = { context: Context; goal: IVL.Formula };

export function simplify({ context, goal }: Case) {
	const reduced = fact(context, goal);
	const guards = context.guards.map(({ owner, formula }) => ({ owner, formula }));
	return { guards, goal: reduced.formula };
}

export function solve(cases: readonly Case[]) {
	const goals = cases.flatMap(({ context, goal }) => constraints(context, goal));
	return Horn.solve(0, goals);
}
