// Infer a predicate from the goals that mention its parameter in scope.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as E from "fp-ts/Either";
import * as O from "fp-ts/Option";
import * as RA from "fp-ts/ReadonlyArray";
import { groupBy, isEqual, isEqualWith } from "lodash";
import { isMatching } from "ts-pattern";
import { Build, Patterns, type IVL } from "./solver/ivl";
import * as Gamma from "./solver/ivl/context";
import type { Assumption, Binding, Constraint } from "./solver/ivl/context";
import * as Simplify from "./solver/ivl/simplify";

export type Predicate = { param: IVL.Binder; body: IVL.Formula; captures: ReadonlyMap<string, number> };
export type Assignment = ReadonlyMap<IVL.Kappa, Predicate>;

export function solve(constraints: readonly Constraint[]): Assignment {
	const goals = constraints.filter(needsProof);
	if (goals.some(unsupported)) {
		return new Map();
	}
	const { left: unresolved, right: bounds } = RA.partitionMap(bound)(goals);
	const blocked = unresolved.flatMap(c => c.context.assumptions.map(a => a.kappa));
	const calls = unresolved.flatMap(({ goal }) => (isMatching(Gamma.Positive, goal.formula) ? [goal.formula.args[0].kappa] : []));

	const assumptions = constraints.flatMap(c => c.context.assumptions);
	const groups = Object.values(groupBy(assumptions, a => a.kappa));
	return new Map(
		groups.flatMap(group => {
			const { kappa, param } = group[0];
			if (blocked.includes(kappa) || group.some(a => !isEqual(a.param.sort, param.sort))) {
				return [];
			}
			const predicates = bounds.filter(b => b.kappa === kappa).map(b => b.predicate);
			if (!predicates.length && calls.includes(kappa)) {
				return [];
			}
			return [[kappa, combine(param, predicates)] as const];
		}),
	);
}

function needsProof({ context, goal: { formula } }: Constraint) {
	if (trivial(formula) || context.guards.some(g => g.formula.tag === "False" || isEqualWith(g.formula, formula, ignoreOrigin))) {
		return false;
	}
	if (isMatching(Gamma.Positive, formula)) {
		const [hole] = formula.args;
		return hole.arg.tag !== "Var" || !Gamma.lookup(context, hole.arg)?.parameters.includes(hole.kappa);
	}
	return true;
}

const Alias = { tag: "Atom", op: "=", args: [Patterns.Term.Var, Patterns.Term.Var] } as const;
const trivial = (f: IVL.Formula) => f.tag === "True" || (isMatching(Alias, f) && Gamma.sameBinder(f.args[0], f.args[1]));
const ignoreOrigin = (_a: unknown, _b: unknown, key?: unknown) => (key === "origin" ? true : undefined);

function unsupported({ context, goal }: Constraint) {
	return (
		context.issue ||
		context.guards.some(g => g.tag !== "Concrete" && !trivial(g.formula)) ||
		goal.tag === "Unsupported" ||
		(goal.tag === "Open" && !isMatching(Gamma.Positive, goal.formula))
	);
}

function bound(constraint: Constraint) {
	const eligible = RA.findLastMap((assumption: Assumption) => {
		const predicate = abstract(assumption, constraint);
		return predicate ? O.some({ kappa: assumption.kappa, predicate }) : O.none;
	});
	return E.fromOption(() => constraint)(constraint.goal.tag === "Concrete" ? eligible(constraint.context.assumptions) : O.none);
}

function abstract({ param, createdAt }: Assumption, { goal, context }: Constraint): Predicate | undefined {
	const captured = (v: Binding) => v.tag !== "Witness" && v.level < createdAt;
	const parameter = (v: Binding) => Gamma.sameBinder(v.binder, param);
	const accepts = (v: Binding) => parameter(v) || captured(v);
	if (goal.variables.length && !goal.variables.some(parameter)) {
		return undefined;
	}

	const local = context.guards.filter(g => !captured(g.owner) && !trivial(g.formula));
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
	const captures = new Map(refs.flatMap(v => (v.tag !== "Witness" && !parameter(v) ? [[v.binder.name, v.level] as const] : [])));
	const body = retained.length ? Build.implies(Build.and(...retained.map(g => g.formula)), goal.formula, goal.formula.origin) : goal.formula;
	return { param, body, captures };
}

function combine(param: IVL.Binder, bounds: readonly Predicate[]): Predicate {
	const arg = Build.var_(param.name, param.sort);
	const bodies = bounds.map(bound => {
		if (bound.param.name === param.name) {
			return bound.body;
		}
		return Simplify.Run.formula(bound.body, new Map([[bound.param.name, arg]]));
	});
	const captures = new Map(bounds.flatMap(d => Array.from(d.captures)));
	const body = bodies.length === 1 ? bodies[0] : Build.and(...bodies);
	return { param, body, captures };
}
