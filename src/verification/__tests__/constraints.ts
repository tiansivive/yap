import * as Horn from "../horn";
import { Build, type IVL } from "../solver/ivl";
import { empty, extend, remaining, resolved, type Context, type Hypothesis } from "../solver/ivl/context";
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

type Case = { context: Context; goal: IVL.Formula };

export function simplify({context, goal}: Case) {
	const reduced = Simplify.reduce(goal, context.definitions);
	if(context.issue || !resolved(context, reduced)) {
		return {guards: context.guards.map(g => g.original), goal};
	}
	const guards = remaining(context).map(g => ({owner: g.original.owner, formula: g.reduced.value}));
	return {guards, goal: reduced.value};
}

export function solve(cases: readonly Case[]) {
	return Horn.solve(cases.flatMap(({context, goal}) => close(context, Horn.requireGoal(context, goal))));
}

function close(context: Context, requirements: Horn.Requirements): Horn.Requirements {
	return context.tag === "Empty" ? requirements : close(context.parent, Horn.discharge(context, requirements));
}
