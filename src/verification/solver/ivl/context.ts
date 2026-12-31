// The logical environment in which verification checks a term.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as RM from "fp-ts/ReadonlyMap";
import * as S from "fp-ts/string";
import { isEqual } from "lodash";
import { isMatching, match } from "ts-pattern";
import { Build } from "./build";
import { Patterns } from "./patterns";
import * as Simplify from "./simplify";
import type { IVL } from "./types";

export type Binding = { tag: "Local" | "Let"; binder: IVL.Binder; level: number } | { tag: "Witness"; binder: IVL.Binder };
export type Hypothesis = { binding: Binding; premise?: IVL.Formula };
export type Context = (Environment & { tag: "Empty" }) | Extension;
export type Extension = Environment & { tag: "Extend"; parent: Context; hypothesis: Hypothesis; assumptions: readonly Assumption[] };
export type Assumption = { kappa: IVL.Kappa; param: IVL.Binder; createdAt: number };
export type Guard = { owner: Binding; formula: IVL.Formula };
type Environment = {
	variables: ReadonlyMap<string, Declaration>;
	definitions: ReadonlyMap<string, Point>;
	guards: readonly Premise[];
	issue?: "Duplicate binder" | "Unresolved parameter" | "Unsupported guard";
};

type Declaration = { binding: Binding; level: number; parameters: readonly IVL.Kappa[] };
type Premise = { original: Guard; reduced: Simplify.Result<IVL.Formula> };
type Point = Simplify.Definition & { guard: Guard };
export const empty: Context = { tag: "Empty", variables: RM.empty, definitions: RM.empty, guards: [] };

export function extend(parent: Context, hypothesis: Hypothesis, createdAt: (kappa: IVL.Kappa) => number): Extension {
	const { binding, premise } = hypothesis;
	const name = binding.binder.name;
	const declaration: Declaration = { binding, level: parent.variables.size, parameters: [] };
	const child: Extension = {
		...parent,
		tag: "Extend",
		parent,
		hypothesis,
		assumptions: [],
		variables: declare(name, declaration)(parent.variables),
		issue: parent.variables.has(name) ? "Duplicate binder" : parent.issue,
	};
	const parts = premise ? conjuncts(premise).map(formula => ({ owner: binding, formula })) : [];
	const introduced = parts.reduce((scope, part) => introduce(scope, part, createdAt), child);
	const assumptions = introduced.assumptions.filter(a => !introduced.definitions.has(a.param.name));
	const context = { ...introduced, assumptions };

	// A result can fix an earlier argument x = 5, or assume κ(x) and make x a parameter again.
	// Only those changes can affect a premise we already simplified in the parent.
	const inherited = context.definitions === parent.definitions ? parent.guards : parent.guards.map(g => evaluate(context, g.original));
	const added = parts.filter(g => g.formula.tag !== "True" && !isMatching(Assumed, g.formula));
	const guards = inherited.concat(added.map(g => evaluate(context, g)));
	const unsupported = guards.some(g => !resolved(context, g.reduced));
	return { ...context, guards, issue: unsupported ? "Unsupported guard" : context.issue };
}

export function resolved(context: Context, result: Simplify.Result<unknown>) {
	return result.refs.every(ref => ref.tag === "Hole" || (ref.tag === "Var" && !!lookup(context, ref)));
}

export function remaining(context: Context) {
	const definitions = Array.from(context.definitions.values(), point => point.guard);
	return context.guards.filter(g => !definitions.includes(g.original));
}

function evaluate(context: Context, guard: Guard): Premise {
	return { original: guard, reduced: Simplify.reduce(guard.formula, context.definitions) };
}

const declare = RM.upsertAt(S.Eq)<Declaration>;
export const Positive = { tag: "Atom", op: "=", args: [Patterns.Term.Hole, { tag: "Bool", value: true }] } as const;
export const Assumed = { ...Positive, args: [{ ...Patterns.Term.Hole, arg: Patterns.Term.Var }, Positive.args[1]] } as const;

export function conjuncts(formula: IVL.Formula, inherited?: string): IVL.Formula[] {
	return match(formula)
		.with(Patterns.Formula.And, ({ values, origin }) => values.flatMap(value => conjuncts(value, origin ?? inherited)))
		.otherwise(f => [f.origin === undefined && inherited !== undefined ? { ...f, origin: inherited } : f]);
}

export function lookup(context: Context, variable: IVL.Binder) {
	const entry = context.variables.get(variable.name);
	return entry && sameBinder(entry.binding.binder, variable) ? entry : undefined;
}

export const sameBinder = (a: IVL.Binder, b: IVL.Binder) => a.name === b.name && isEqual(a.sort, b.sort);

function introduce(context: Extension, guard: Guard, createdAt: (kappa: IVL.Kappa) => number): Extension {
	return match(guard.formula)
		.with(Assumed, ({ args: [{ kappa, arg }] }) => {
			const entry = lookup(context, arg);
			if (!entry) {
				return { ...context, issue: "Unresolved parameter" as const };
			}
			const assumption = { kappa, param: entry.binding.binder, createdAt: createdAt(kappa) };
			const parameter = declare(arg.name, { ...entry, parameters: entry.parameters.concat(kappa) });
			return {
				...context,
				variables: parameter(context.variables),
				assumptions: context.assumptions.concat(assumption),
				definitions: implied(context, context.definitions.get(arg.name)?.rhs, kappa) ? context.definitions : RM.deleteAt(S.Eq)(arg.name)(context.definitions),
			};
		})
		.with({ ...Patterns.Formula.Atom, op: "=" }, ({ args: [a, b] }) => {
			const point = definition(context, a, b) ?? definition(context, b, a);
			if (!point) {
				return context;
			}
			return { ...context, definitions: RM.upsertAt(S.Eq)<Point>(point.name, {rhs:point.rhs,guard})(context.definitions) };
		})
		.otherwise(() => context);
}

function definition(context: Context, left: IVL.Term, rhs: IVL.Term) {
	if (left.tag !== "Var" || !isEqual(left.sort, Build.sortOf(rhs))) {
		return undefined;
	}
	const entry = lookup(context, left);
	if (!entry || entry.binding.tag === "Local" || entry.parameters.some(kappa => !implied(context, rhs, kappa)) || context.definitions.has(left.name)) {
		return undefined;
	}
	const refs = Simplify.inspect(rhs).refs;
	const earlier = refs.every(ref => { if(ref.tag !== "Var") return ref.tag === "Hole"; const dependency = lookup(context, ref); return dependency && dependency.level < entry.level; });
	return earlier ? { name: left.name, rhs } : undefined;
}

// Checking an argument x can produce a fresh v with κ(v) and v = x.
// When Γ already contains κ(x), both occurrences name the same parameter.
function implied(context: Context, rhs: IVL.Term | undefined, kappa: IVL.Kappa) {
	return rhs?.tag === "Var" && lookup(context, rhs)?.parameters.includes(kappa);
}
