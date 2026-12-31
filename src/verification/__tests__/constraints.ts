import * as Horn from "../horn";
import { Build, type IVL } from "../solver/ivl";
import { empty, extend, fact, type Context, type Hypothesis } from "../solver/ivl/context";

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

type Case = { context: Context; goal: IVL.Formula };

export function simplify({ context, goal }: Case) {
	const reduced = fact(context, goal);
	const guards = context.guards.map(({ owner, formula }) => ({ owner, formula }));
	return { guards, goal: reduced.formula };
}

export function solve(cases: readonly Case[]) {
	return Horn.solve(cases.flatMap(({ context, goal }) => close(context, Horn.requireGoal(context, goal))));
}

function close(context: Context, requirements: Horn.Requirements): Horn.Requirements {
	return context.tag === "Empty" ? requirements : close(context.parent, Horn.discharge(context, requirements));
}
