// The verification context at a goal, shared by every conjunct of that goal.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as RM from "fp-ts/ReadonlyMap";
import * as S from "fp-ts/string";
import { isEqual } from "lodash";
import { isMatching, match } from "ts-pattern";
import { Build } from "./build";
import { Patterns } from "./patterns";
import { type Binding, open, sameBinder } from "./scope";
import type { IVL } from "./types";

export type Hypothesis = { binding: Binding; premise?: IVL.Formula };
export type Context = {
	variables: ReadonlyMap<string, Declaration>;
	assumptions: readonly Assumption[];
	issue?: "Duplicate binder" | "Unresolved parameter" | "Unsupported guard";
} & ({ tag: "Empty" } | Extension);

type Extension = { tag: "Extend"; parent: Context; hypothesis: Hypothesis; guards: readonly Guard[] };
type Declaration = { binding: Binding; level: number; role?: Definition | { tag: "Parameter" } };
export type Definition = { tag: "Definition"; name: string; rhs: IVL.Term };
export type Guard = { owner: Binding; formula: IVL.Formula; definition?: Definition };
export type Assumption = { owner: Binding; kappa: IVL.Kappa; param: IVL.Binder; createdAt: number };

export const empty: Context = { tag: "Empty", variables: RM.empty, assumptions: [] };

export function extend(parent: Context, hypothesis: Hypothesis, createdAt: (kappa: IVL.Kappa) => number): Context {
	const { binding, premise } = hypothesis;
	const declaration = { binding, level: parent.variables.size };
	const name = binding.binder.name;
	const child: Context & Extension = {
		tag: "Extend",
		parent,
		hypothesis,
		guards: [],
		variables: declare(name, declaration)(parent.variables),
		assumptions: parent.assumptions,
		issue: parent.variables.has(name) ? "Duplicate binder" : parent.issue,
	};
	return premise ? conjuncts(premise).reduce<Context & Extension>((scope, part) => introduce(scope, part, createdAt), child) : child;
}

export function lookup(context: Context, variable: IVL.Binder) {
	const entry = context.variables.get(variable.name);
	return entry && sameBinder(entry.binding.binder, variable) ? entry : undefined;
}

export function* guards(context: Context): Generator<Guard> {
	if (context.tag === "Extend") {
		yield* guards(context.parent);
		yield* context.guards;
	}
}

export function conjuncts(formula: IVL.Formula, inherited?: string): IVL.Formula[] {
	return match(formula)
		.with(Patterns.Formula.And, ({ values, origin }) => values.flatMap(value => conjuncts(value, origin ?? inherited)))
		.otherwise(f => [f.origin === undefined && inherited !== undefined ? { ...f, origin: inherited } : f]);
}

export const Positive = { tag: "Atom", op: "=", args: [Patterns.Term.Hole, { tag: "Bool", value: true }] } as const;
export const Assumed = { ...Positive, args: [{ ...Patterns.Term.Hole, arg: Patterns.Term.Var }, Positive.args[1]] } as const;

function introduce(context: Context & Extension, formula: IVL.Formula, createdAt: (kappa: IVL.Kappa) => number): Context & Extension {
	const owner = context.hypothesis.binding;
	return match(formula)
		.with(Patterns.Formula.True, () => context)
		.with(Assumed, ({ args: [{ kappa, arg }] }) => {
			const entry = lookup(context, arg);
			if (!entry) {
				return { ...context, issue: "Unresolved parameter" as const };
			}
			const assumption = { owner, kappa, param: entry.binding.binder, createdAt: createdAt(kappa) };
			const parameter = declare(arg.name, { ...entry, role: { tag: "Parameter" } });
			return { ...context, variables: parameter(context.variables), assumptions: context.assumptions.concat(assumption) };
		})
		.otherwise(() => guard(context, { owner, formula }));
}

function guard(context: Context & Extension, premise: Guard): Context & Extension {
	if (!open(v => !!lookup(context, v)).formula(premise.formula)) {
		return { ...context, issue: "Unsupported guard", guards: context.guards.concat(premise) };
	}

	const point = match(premise.formula)
		.with({ ...Patterns.Formula.Atom, op: "=" }, ({ args: [a, b] }) => definition(context, a, b) ?? definition(context, b, a))
		.otherwise(() => undefined);
	if (!point) {
		return { ...context, guards: context.guards.concat(premise) };
	}

	const variables = declare(point.role.name, point)(context.variables);
	const guards = context.guards.concat({ ...premise, definition: point.role });
	return { ...context, variables, guards };
}

// A result refinement can fix an argument x. The expression for x may use
// exactly the variables that were in scope when x was introduced.
function definition(context: Context, left: IVL.Term, rhs: IVL.Term) {
	if (!isMatching(Patterns.Term.Var, left)) {
		return undefined;
	}
	const entry = lookup(context, left);
	if (!entry || entry.binding.tag !== "Witness" || entry.role || !isEqual(left.sort, Build.sortOf(rhs))) {
		return undefined;
	}
	const outer = open(v => {
		const dependency = lookup(context, v);
		return !!dependency && dependency.level < entry.level;
	});
	return outer.term(rhs) ? { ...entry, role: { tag: "Definition" as const, name: left.name, rhs } } : undefined;
}

const declare = RM.upsertAt(S.Eq)<Declaration>;
