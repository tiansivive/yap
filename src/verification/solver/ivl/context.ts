// The logical environment in which verification checks a term.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as RM from "fp-ts/ReadonlyMap";
import * as S from "fp-ts/string";
import { isEqual, partition, uniq } from "lodash";
import { isMatching, match } from "ts-pattern";
import { Build } from "./build";
import { Patterns } from "./patterns";
import * as Simplify from "./simplify";
import type { IVL } from "./types";

export type Binding = { tag: "Local" | "Let"; binder: IVL.Binder; level: number } | { tag: "Witness"; binder: IVL.Binder };
export type Hypothesis = { binding: Binding; premise?: IVL.Formula };
export type Constraint = { context: Context; goal: Fact };
type Extension = Context & { hypothesis: Hypothesis };
export type Assumption = { kappa: IVL.Kappa; parameter: Binding; createdAt: number };
export type Context = {
	assumptions: readonly Assumption[];
	variables: ReadonlyMap<string, Declaration>;
	definitions: ReadonlyMap<string, Point>;
	guards: readonly Guard[];
	premises: readonly Premise[];
	issue?: "Duplicate binder" | "Unresolved parameter" | "Unsupported guard";
};

type Declaration = { binding: Binding; level: number; parameters: readonly IVL.Hole[] };
type Premise = { owner: Binding; formula: IVL.Formula };
type Point = Simplify.Definition & { premise: Premise };
export type Guard = Fact & { owner: Binding };
export type Fact = { tag: "Concrete" | "Open" | "Unsupported"; formula: IVL.Formula; variables: readonly Binding[] };
export const empty: Context = { assumptions: [], variables: RM.empty, definitions: RM.empty, guards: [], premises: [] };

export function extend(parent: Context, hypothesis: Hypothesis, createdAt: (kappa: IVL.Kappa) => number): Context {
	const { binding, premise } = hypothesis;
	const name = binding.binder.name;
	const declaration: Declaration = { binding, level: parent.variables.size, parameters: [] };
	const child: Extension = {
		...parent,
		hypothesis,
		variables: declare(name, declaration)(parent.variables),
		issue: parent.variables.has(name) ? "Duplicate binder" : parent.issue,
	};
	const [parameters, conditions] = partition(premise ? conjuncts(premise) : [], f => isMatching(Assumed, f));
	const added = conditions.filter(f => f.tag !== "True").map(formula => ({ owner: binding, formula }));
	const defined = added.reduce(define, child);
	const scope = parameters.reduce((current, { args: [hole] }) => assume(current, hole, createdAt(hole.kappa)), defined);
	const premises = parent.premises.concat(added);
	const guards = scope.guards.concat(simplify(scope, added));
	const issue = guards.some(g => g.tag === "Unsupported") ? "Unsupported guard" : scope.issue;
	return { ...scope, premises, guards, issue };
}

const declare = RM.upsertAt(S.Eq)<Declaration>;
export const Positive = { tag: "Atom", op: "=", args: [Patterns.Term.Hole, { tag: "Bool", value: true }] } as const;
const Assumed = { ...Positive, args: [{ ...Patterns.Term.Hole, arg: Patterns.Term.Var }, Positive.args[1]] } as const;

export function assumes(context: Context, goal: IVL.Formula) {
	if (!isMatching(Assumed, goal)) {
		return false;
	}
	const [hole] = goal.args;
	return lookup(context, hole.arg)?.parameters.some(p => isEqual(p, hole)) ?? false;
}

export function constraints(context: Context, goal: IVL.Formula): Constraint[] {
	return conjuncts(goal).map(part => ({ context, goal: fact(context, part) }));
}

function conjuncts(formula: IVL.Formula, inherited?: string): IVL.Formula[] {
	return match(formula)
		.with(Patterns.Formula.And, ({ values, origin }) => values.flatMap(value => conjuncts(value, origin ?? inherited)))
		.otherwise(f => [f.origin === undefined && inherited !== undefined ? { ...f, origin: inherited } : f]);
}

function define(context: Extension, premise: Premise): Extension {
	if (context.issue || premise.formula.tag !== "Atom" || premise.formula.op !== "=") {
		return context;
	}
	const [a, b] = premise.formula.args;
	const point = onePoint(context, a, b) ?? onePoint(context, b, a);
	if (!point) {
		return context;
	}
	const definitions = RM.upsertAt(S.Eq)<Point>(point.name, { rhs: point.rhs, premise })(context.definitions);
	return specialize(context, point.name, definitions);
}

function onePoint(context: Context, left: IVL.Term, rhs: IVL.Term) {
	if (left.tag !== "Var" || !isEqual(left.sort, Build.sortOf(rhs))) {
		return undefined;
	}
	const entry = lookup(context, left);
	if (!entry || entry.binding.tag === "Local" || entry.parameters.length || context.definitions.has(left.name)) {
		return undefined;
	}

	// A later result may fix an earlier argument x = 5. Every name in the replacement must be available where x was introduced.
	const expression = Simplify.inspect(rhs);
	const available = expression.refs.every(ref => {
		if (ref.tag !== "Var") {
			return ref.tag === "Hole";
		}
		const dependency = lookup(context, ref);
		return dependency && dependency.level < entry.level;
	});
	return available ? { name: left.name, rhs: expression.value } : undefined;
}

function assume(context: Extension, hole: IVL.Hole & { arg: IVL.Binder }, createdAt: number): Extension {
	const { kappa, arg } = hole;
	const entry = lookup(context, arg);
	if (!entry) {
		return { ...context, issue: "Unresolved parameter" };
	}
	// Checking x can introduce a fresh v with κ(v) and v = x. When Γ already contains κ(x), the requirement belongs to x.
	const rhs = context.definitions.get(arg.name)?.rhs;
	const variables = declare(arg.name, { ...entry, parameters: entry.parameters.concat(hole) })(context.variables);
	if (rhs?.tag === "Var" && lookup(context, rhs)?.parameters.some(p => p.kappa === kappa && isEqual(p.env, hole.env))) {
		return { ...context, variables };
	}
	const assumption = { kappa, parameter: entry.binding, createdAt };
	const scope = { ...context, variables, assumptions: context.assumptions.concat(assumption) };
	return rhs ? specialize(scope, arg.name, RM.deleteAt(S.Eq)(arg.name)(context.definitions)) : scope;
}

function specialize(context: Extension, name: string, definitions: Context["definitions"]): Extension {
	const scope = { ...context, definitions };
	if (name === context.hypothesis.binding.binder.name) {
		return scope;
	}
	// In ∀x. x < 8 ⇒ ∀r. x = 5 ⇒ …, the new equality also simplifies the earlier premise x < 8.
	return { ...scope, guards: simplify(scope, scope.premises) };
}

function simplify(context: Context, premises: readonly Premise[]): Guard[] {
	return premises.flatMap(premise => {
		const { formula, owner } = premise;
		if (formula.tag === "Atom" && formula.args.some(t => t.tag === "Var" && context.definitions.get(t.name)?.premise === premise)) {
			return [];
		}
		return [{ owner, ...fact(context, formula) }];
	});
}

export function fact(context: Context, input: IVL.Formula): Fact {
	const { value: formula, refs } = Simplify.reduce(input, context.definitions);
	const variables = refs.filter(ref => ref.tag === "Var").map(ref => lookup(context, ref)?.binding);
	if (variables.includes(undefined) || refs.some(ref => ref.tag !== "Var" && ref.tag !== "Hole")) {
		return { tag: "Unsupported", formula, variables: [] };
	}
	const tag = refs.some(ref => ref.tag === "Hole") ? "Open" : "Concrete";
	return { tag, formula, variables: uniq(variables.filter(v => v !== undefined)) };
}

export function lookup(context: Context, variable: IVL.Binder) {
	const entry = context.variables.get(variable.name);
	return entry && sameBinder(entry.binding.binder, variable) ? entry : undefined;
}

export const sameBinder = (a: IVL.Binder, b: IVL.Binder) => a.name === b.name && isEqual(a.sort, b.sort);
