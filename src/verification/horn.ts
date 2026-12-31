// A binder can discharge a requirement using its parameter and the locals visible when the predicate was created.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as E from "fp-ts/Either";
import * as RA from "fp-ts/ReadonlyArray";
import { groupBy, isEqual, isEqualWith } from "lodash";
import { isMatching, match } from "ts-pattern";
import { Build, Patterns, type IVL } from "./solver/ivl";
import * as Gamma from "./solver/ivl/context";
import type { Assumption, Binding, Guard, Fact } from "./solver/ivl/context";
import * as Simplify from "./solver/ivl/simplify";

export type Predicate = { param: IVL.Binder; body: IVL.Formula; captures: ReadonlyMap<string, number> };
export type Assignment = ReadonlyMap<IVL.Kappa, Predicate>;

export type Requirements = readonly Requirement[];
type Requirement =
	| Pending
	| Definition
	| { tag: "Call"; hole: IVL.Hole; guards: readonly Guard[] }
	| { tag: "Open"; kappa: IVL.Kappa }
	| { tag: "Unsupported" };
type Definition = { tag: "Definition"; kappa: IVL.Kappa; predicate: Predicate };
type Pending = { tag: "Pending"; goal: Fact; guards: readonly Guard[]; open: readonly IVL.Kappa[] };

export function requireGoal(context: Gamma.Context, goal: IVL.Formula): Requirements {
	if (context.guards.some(g => g.formula.tag === "False")) {
		return [];
	}
	const guards = context.guards.filter(g => g.formula.tag !== "True" && !reflexive(g.formula));
	return Gamma.conjuncts(goal).flatMap((part): Requirements => {
		const fact = Gamma.fact(context, part);
		const { formula } = fact;
		if (formula.tag === "True" || reflexive(formula)) {
			return [];
		}
		if (context.issue || fact.tag === "Unsupported" || guards.some(g => g.tag !== "Concrete")) {
			return [{ tag: "Unsupported" }];
		}
		if (guards.some(g => isEqualWith(g.formula, formula, ignoreOrigin))) {
			return [];
		}
		if (isMatching(Gamma.Positive, formula)) {
			const [hole] = formula.args;
			if (hole.arg.tag === "Var" && Gamma.lookup(context, hole.arg)?.parameters.includes(hole.kappa)) {
				return [];
			}
			return [{ tag: "Call", hole, guards }];
		}
		if (fact.tag === "Open") {
			return [{ tag: "Unsupported" }];
		}
		return [{ tag: "Pending", goal: fact, guards, open: [] }];
	});
}

const reflexive = (f: IVL.Formula) => isMatching(Alias, f) && Gamma.sameBinder(f.args[0], f.args[1]);
const ignoreOrigin = (_a: unknown, _b: unknown, key?: unknown) => (key === "origin" ? true : undefined);

export function discharge(context: Gamma.Extension, requirements: Requirements): Requirements {
	return context.assumptions.reduceRight(close, requirements);
}

function close(requirements: Requirements, assumption: Assumption): Requirements {
	const { kappa, param } = assumption;
	const { left: pending, right: bounds } = RA.partitionMap((requirement: Requirement): E.Either<Requirement, Predicate> => {
		if (requirement.tag !== "Pending") {
			return E.left(requirement);
		}
		const predicate = abstract(assumption, requirement);
		return predicate ? E.right(predicate) : E.left({ ...requirement, open: requirement.open.concat(kappa) });
	})(requirements);
	if (pending.some(r => r.tag === "Call")) {
		return pending.concat({ tag: "Open", kappa });
	}
	const definition: Definition = { tag: "Definition", kappa, predicate: combine(param, bounds) };
	return [definition, ...pending];
}

function abstract({ param, createdAt }: Assumption, { goal, guards }: Pending): Predicate | undefined {
	const captured = (v: Binding) => v.tag !== "Witness" && v.level < createdAt;
	const parameter = (v: Binding) => Gamma.sameBinder(v.binder, param);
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
	const captures = new Map(refs.flatMap(v => (v.tag !== "Witness" && !parameter(v) ? [[v.binder.name, v.level] as const] : [])));
	const body = retained.length ? Build.implies(Build.and(...retained.map(g => g.formula)), goal.formula, goal.formula.origin) : goal.formula;
	return { param, body, captures };
}

const Alias = { tag: "Atom", op: "=", args: [Patterns.Term.Var, Patterns.Term.Var] } as const;

export function solve(requirements: Requirements): Assignment {
	if (requirements.some(r => r.tag === "Unsupported")) {
		return new Map();
	}
	const open = requirements.flatMap(r =>
		match(r)
			.with({ tag: "Open" }, ({ kappa }) => [kappa])
			.with({ tag: "Pending" }, r => r.open)
			.otherwise(() => []),
	);
	const calls = requirements.flatMap(r => (r.tag === "Call" ? [r.hole.kappa] : []));
	const definitions = requirements.filter(d => d.tag === "Definition");
	const groups = Object.values(groupBy(definitions, d => d.kappa));
	return new Map(
		groups.flatMap(group => {
			const {
				kappa,
				predicate: { param },
			} = group[0];
			if (open.includes(kappa) || group.some(d => !isEqual(d.predicate.param.sort, param.sort))) {
				return [];
			}
			const bounds = group.map(d => d.predicate).filter(p => p.body.tag !== "True");
			if (!bounds.length && calls.includes(kappa)) {
				return [];
			}
			return [[kappa, combine(param, bounds)] as const];
		}),
	);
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
