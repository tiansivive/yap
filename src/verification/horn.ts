// Direct Horn inference assigns each concrete goal to the innermost assumed predicate
// that can express it in its creation scope. IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as Eff from "@yap/utils/effects";
import * as O from "fp-ts/lib/Option";
import { pipe } from "fp-ts/lib/function";
import * as RA from "fp-ts/ReadonlyArray";
import * as RM from "fp-ts/ReadonlyMap";
import fp from "lodash/fp";
import { isEqual, isEqualWith, isObject, omit } from "lodash";
import { isMatching, match } from "ts-pattern";
import { Build, Patterns, type IVL } from "./solver/ivl";
import { boundBy, concrete, distinct, sameBinder } from "./solver/ivl/scope";
import * as Simplify from "./solver/ivl/simplify";

export const Positive = { tag: "Atom", op: "=", args: [Patterns.Term.Hole, { tag: "Bool", value: true }] } as const;
export const Assumed = { ...Positive, args: [{ ...Patterns.Term.Hole, arg: Patterns.Term.Var }, Positive.args[1]] } as const;
const Alias = { tag: "Atom", op: "=", args: [Patterns.Term.Var, Patterns.Term.Var] } as const;

export function* solve(constraints: readonly Constraint[]): Eff.Eff<never, Assignment> {
	const uses = yield* Eff.traverse(constraints, requirements);
	const groups = pipe(uses, O.sequenceArray, O.getOrElse(RA.zero<Use[]>), RA.flatten, fp.groupBy<Use>("kappa"), Object.values);
	const entries = yield* Eff.traverse(groups, combine);
	return new Map(entries.flat());
}

export type Assumption = { kappa: IVL.Kappa; param: IVL.Binder; level?: number };
export type Guard = IVL.Guard;
export type Scope = { binders: readonly IVL.Binder[]; assumptions: readonly Assumption[]; guards: readonly Guard[] };
export type Constraint = Scope & { goal: IVL.Formula };
export type Predicate = { param: IVL.Binder; body: IVL.Formula };
export type Assignment = ReadonlyMap<IVL.Kappa, Predicate>;

type Definition = { tag: "Definition"; kappa: IVL.Kappa; predicate: Predicate };
type Use = Definition | { tag: "Open"; kappa: IVL.Kappa } | { tag: "Goal"; kappa: IVL.Kappa };

function* requirements(clause: Constraint) {
	const implication = yield* Simplify.implication(clause);
	return classify(clause, implication);
}

function classify({ binders, assumptions }: Scope, implication: IVL.Implication): O.Option<Use[]> {
	const { goal } = implication;
	const guards = implication.guards.map(g => g.formula);
	if (guards.some(isMatching(Patterns.Formula.False))) {
		return O.some([]);
	}
	const bound = boundBy(binders);
	const scope = concrete(bound);
	const candidates = assumptions.filter(({ param }) => bound(param));
	const definitions: Definition[] = candidates.map(({ kappa, param }) => ({ tag: "Definition", kappa, predicate: { param, body: Build.true_() } }));
	const wellScoped = distinct(binders) && candidates.length === assumptions.length && guards.every(scope.formula);
	const open = (): Use[] => candidates.map(({ kappa }) => ({ tag: "Open", kappa }));

	return match(goal)
		.with(Patterns.Formula.True, () => O.some(definitions))
		.when(
			() => !wellScoped,
			() => O.none,
		)
		.when(
			g => discharged(g, guards, candidates),
			() => O.some(definitions),
		)
		.with(Positive, ({ args: [hole] }): O.Option<Use[]> => (scope.term(hole.arg) ? O.some<Use[]>([...open(), { tag: "Goal", kappa: hole.kappa }]) : O.none))
		.when(scope.formula, () => {
			const selected = innermost(candidates, binders, implication);
			return O.some(selected ? [...definitions, selected] : open());
		})
		.otherwise(() => O.none);
}

const discharged = (goal: IVL.Formula, guards: readonly IVL.Formula[], assumptions: readonly Assumption[]): boolean =>
	guards.some(p => isEqualWith(p, goal, ignoreOrigin)) ||
	match(goal)
		.with(Assumed, ({ args: [hole] }) => assumptions.some(({ kappa, param }) => hole.kappa === kappa && sameBinder(hole.arg, param)))
		.with({ tag: "Atom", op: "=" }, ({ args: [a, b] }) => isEqual(a, b) && concrete(() => true).formula(goal))
		.otherwise(() => false);

// Formula origins describe proof diagnostics. The same premise can reach its goal from a different source site.
const ignoreOrigin = (left: unknown, right: unknown): boolean | undefined =>
	isObject(left) && isObject(right) && ("origin" in left || "origin" in right)
		? isEqualWith(omit(left, "origin"), omit(right, "origin"), ignoreOrigin)
		: undefined;

const innermost = (candidates: Assumption[], binders: readonly IVL.Binder[], implication: IVL.Implication): Definition | undefined =>
	candidates.reduceRight<Definition | undefined>((selected, candidate) => {
		if (selected) {
			return selected;
		}
		const body = abstract(candidate, binders, implication);
		return body && { tag: "Definition", kappa: candidate.kappa, predicate: { param: candidate.param, body } };
	}, undefined);

const abstract = ({ param, level = 0 }: Assumption, binders: readonly IVL.Binder[], { guards: premises, goal }: IVL.Implication): IVL.Formula | undefined => {
	// A match witness can share a level with a lexical binding in the branch.
	const outer = (v: IVL.Binder) => v.level !== undefined && v.level < level && binders.some(b => b.level === v.level && sameBinder(b, v));
	const accepts = (v: IVL.Binder) => sameBinder(param, v) || outer(v);
	// Keep a requirement such as live s Fetch on s when a later argument is in scope.
	const onlyOuter = concrete(outer).formula(goal) && !concrete(() => false).formula(goal);
	const scope = concrete(accepts);
	if (onlyOuter || !scope.formula(goal)) {
		return undefined;
	}
	// A caller already satisfies the contracts of earlier binders. Branch and subtype
	// premises belong to the use site, even when they mention only captured variables.
	const guards = premises.filter(g => g.declaredAt === undefined || g.declaredAt >= level).map(g => g.formula);
	// A local equality v = key admits every key when v occurs only in this guard.
	const local = guards.filter(guard =>
		match(guard)
			.with(Alias, ({ args: [left, right] }) => {
				const elsewhere = [goal, ...guards.filter(g => g !== guard)];
				const isolated = (v: IVL.Binder) => !accepts(v) && elsewhere.every(concrete(other => other.name !== v.name).formula);
				return !isEqual(left.sort, right.sort) || !(isolated(left) || isolated(right));
			})
			.otherwise(() => true),
	);
	if (!local.every(scope.formula)) {
		return undefined;
	}
	return local.length ? Build.implies(Build.and(...local), goal, goal.origin) : goal;
};

const variable = ({ name, sort, level }: IVL.Binder) => Build.var_(name, sort, level);

function* combine(uses: Use[]): Eff.Eff<never, [IVL.Kappa, Predicate][]> {
	const definitions = uses.filter(u => isMatching({ tag: "Definition" }, u)).map(d => d.predicate);
	if (!definitions.length || uses.some(isMatching({ tag: "Open" }))) {
		return [];
	}
	const { param } = definitions[0];
	if (!definitions.every(p => isEqual(p.param.sort, param.sort))) {
		return [];
	}
	const arg = variable(param);
	const requirements = definitions.filter(d => !isMatching(Patterns.Formula.True, d.body));
	const bodies = yield* Eff.traverse(requirements, d => Simplify.under(RM.singleton(d.param.name, arg), () => Simplify.formula(d.body)));
	if (!bodies.length && uses.some(isMatching({ tag: "Goal" }))) {
		return [];
	}
	return [[uses[0].kappa, { param, body: bodies.length === 1 ? bodies[0] : Build.and(...bodies) }]];
}
