// A binder can discharge a requirement using its parameter and the locals visible when the predicate was created.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import { groupBy, isEqual, isEqualWith, uniq } from "lodash";
import { isMatching, match } from "ts-pattern";
import { Build, Patterns, type IVL } from "./solver/ivl";
import * as Context from "./solver/ivl/context";
import type { Assumption, Binding } from "./solver/ivl/context";
import * as Simplify from "./solver/ivl/simplify";

export type Predicate = { param: IVL.Binder; body: IVL.Formula; captures: ReadonlyMap<string, number> };
export type Assignment = ReadonlyMap<IVL.Kappa, Predicate>;

export type Requirements = readonly Requirement[];
type Requirement = Pending | Definition | { tag: "Call"; hole: IVL.Hole; guards: readonly Context.Guard[] } | { tag: "Open"; kappa: IVL.Kappa } | { tag: "Unsupported" };
type Definition = { tag: "Definition"; kappa: IVL.Kappa; predicate: Predicate };
type Pending = { tag: "Pending"; goal: Fact; guards: readonly Guard[]; open: readonly IVL.Kappa[] };
type Fact = { formula: IVL.Formula; variables: readonly Binding[] };
type Guard = Context.Guard & Fact;

export function requireGoal(context: Context.Context, goal: IVL.Formula): Requirements {
	const guards = Context.remaining(context);
	if (guards.some(g => g.reduced.value.tag === "False")) {
		return [];
	}
	const premises = guards.filter(g => g.reduced.value.tag !== "True" && !reflexive(context, g.reduced)).map(({ original, reduced }) => ({ owner: original.owner, ...fact(context, reduced) }));
	return Context.conjuncts(goal).flatMap((part): Requirements => {
		const result = Simplify.reduce(part, context.definitions);
		const formula = result.value;
		if (formula.tag === "True") {
			return [];
		}
		if (context.issue || guards.some(g => !concrete(g.reduced))) {
			return [{ tag: "Unsupported" }];
		}
		if (premises.some(g => isEqualWith(g.formula, formula, ignoreOrigin)) || reflexive(context, result)) {
			return [];
		}
		if (!Context.resolved(context, result)) {
			return [{ tag: "Unsupported" }];
		}
		if (isMatching(Context.Positive, formula)) {
			return [{ tag: "Call", hole: formula.args[0], guards: premises }];
		}
		if (!concrete(result)) {
			return [{ tag: "Unsupported" }];
		}
		return [{ tag: "Pending", goal: fact(context, result), guards: premises, open: [] }];
	});
}

const concrete = (result: Simplify.Result<IVL.Formula>) => result.refs.every(ref => ref.tag === "Var");

function fact(context: Context.Context, result: Simplify.Result<IVL.Formula>): Fact {
	const variables = result.refs.flatMap(ref => {
		const variable = ref.tag === "Var" && Context.lookup(context, ref);
		return variable ? [variable.binding] : [];
	});
	return { formula: result.value, variables: uniq(variables) };
}

function reflexive(context: Context.Context, result: Simplify.Result<IVL.Formula>) {
	return match(result.value)
		.with(Context.Assumed, ({ args: [{ kappa, arg }] }) => Context.lookup(context, arg)?.parameters.includes(kappa))
		.with({ tag: "Atom", op: "=" }, ({ args: [a, b] }) => isEqual(a, b) && concrete(result))
		.otherwise(() => false);
}

const ignoreOrigin = (_a: unknown, _b: unknown, key?: unknown) => key === "origin" ? true : undefined;

export function discharge(context: Context.Extension, requirements: Requirements): Requirements {
	return context.assumptions.reduceRight<Requirements>((remaining, assumption) => {
		const { kappa, param } = assumption;
		const inherited = remaining.map((requirement): Requirement => {
			if (requirement.tag !== "Pending") {
				return requirement;
			}
			const predicate = abstract(assumption, requirement);
			return predicate ? { tag: "Definition", kappa, predicate } : { ...requirement, open: requirement.open.concat(kappa) };
		});
		if (inherited.some(r => r.tag === "Call")) {
			return inherited.concat({ tag: "Open", kappa });
		}
		const identity: Definition = { tag: "Definition", kappa, predicate: { param, body: Build.true_(), captures: new Map() } };
		return [identity, ...inherited];
	}, requirements);
}

function abstract({ param, createdAt }: Assumption, { goal, guards }: Pending): Predicate | undefined {
	const captured = (v: Binding) => v.tag !== "Witness" && v.level < createdAt;
	const parameter = (v: Binding) => Context.sameBinder(v.binder, param);
	const accepts = (v: Binding) => parameter(v) || captured(v);
	if (goal.variables.length && !goal.variables.some(parameter)) {
		return undefined;
	}

	const local = guards.filter(g => !captured(g.owner));
	const variables = goal.variables.concat(local.flatMap(g => g.variables));
	// In ∀v. v = x ⇒ P(x), every x admits a witness v. The equality contributes no condition on x.
	const retained = local.filter(guard => {
		if (!isMatching(Alias, guard.formula)) {
			return true;
		}
		return guard.variables.every(v => accepts(v) || variables.filter(other => other === v).length > 1);
	});
	const refs = goal.variables.concat(retained.flatMap(g => g.variables));
	if (!refs.every(accepts)) {
		return undefined;
	}
	const captures = new Map(refs.flatMap(v => v.tag !== "Witness" && !parameter(v) ? [[v.binder.name, v.level] as const] : []));
	const body = retained.length ? Build.implies(Build.and(...retained.map(g => g.formula)), goal.formula, goal.formula.origin) : goal.formula;
	return { param, body, captures };
}

const Alias = { tag: "Atom", op: "=", args: [Patterns.Term.Var, Patterns.Term.Var] } as const;

export function solve(requirements: Requirements): Assignment {
	if (requirements.some(r => r.tag === "Unsupported")) {
		return new Map();
	}
	const open = requirements.flatMap(r => match(r)
		.with({ tag: "Open" }, ({ kappa }) => [kappa])
		.with({ tag: "Pending" }, r => r.open)
		.otherwise(() => []));
	const calls = requirements.flatMap(r => r.tag === "Call" ? [r.hole.kappa] : []);
	const definitions = requirements.filter(d => d.tag === "Definition").filter(d => !open.includes(d.kappa));
	return new Map(Object.values(groupBy(definitions, d => d.kappa)).flatMap(group => {
		const { kappa, predicate: {param} } = group[0];
		const bounds = group.map(d => d.predicate).filter(p => p.body.tag !== "True");
		if ((!bounds.length && calls.includes(kappa)) || group.some(d => !isEqual(d.predicate.param.sort, param.sort))) {
			return [];
		}
		const arg = Build.var_(param.name, param.sort);
		const bodies = bounds.map(bound => bound.param.name === param.name ? bound.body : Simplify.Run.formula(bound.body, new Map([[bound.param.name, arg]])));
		const captures = new Map(bounds.flatMap(d => Array.from(d.captures)));
		return [[kappa, { param, body: bodies.length === 1 ? bodies[0] : Build.and(...bodies), captures }] as const];
	}));
}
