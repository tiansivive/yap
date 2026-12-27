// Simplify open IVL terms and formulas under scoped definitions.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as Eff from "@yap/utils/effects";
import * as O from "fp-ts/Option";
import * as RA from "fp-ts/ReadonlyArray";
import * as RM from "fp-ts/ReadonlyMap";
import * as S from "fp-ts/string";
import { isEqual } from "lodash";
import { match, P } from "ts-pattern";
import * as Arithmetic from "./arithmetic";
import { Build } from "./build";
import { Patterns } from "./patterns";
import { boundBy, distinct, sameBinder, scoped } from "./scope";
import type { IVL } from "./types";

type Bindings = ReadonlyMap<string, IVL.Term>;
const env = Eff.reader<Bindings, "IVL.Env">("IVL.Env");
type Simplification<A> = Eff.Eff<Eff.Actions<typeof env>, A>;
type Scope = { binders: readonly IVL.Binder[]; assumptions: readonly { param: IVL.Binder }[] };
const Equality = { ...Patterns.Formula.Atom, op: "=" } as const;

export function* implication({ binders, assumptions, guards, goal }: Scope & IVL.Implication) {
	// An opaque row or quantifier could hide a use of a witness after its equality disappears.
	const scope = scoped(boundBy(binders), "open");
	if (!distinct(binders) || !scope.formula(goal) || !guards.every(g => scope.formula(g.formula))) {
		return { guards, goal };
	}
	return yield* under(RM.empty, () => visit(0, guards));

	function* visit(index: number, premises: readonly IVL.Guard[]): Simplification<IVL.Implication> {
		const binder = binders[index];
		if (!binder || !premises.length) {
			return { guards: yield* Eff.traverse(premises, simplifyGuard), goal: yield* formula(goal) };
		}
		if (binder.level !== undefined || assumptions.some(({ param }) => sameBinder(param, binder))) {
			return yield* visit(index + 1, premises);
		}
		const point = O.toUndefined(definition(binder, binders.slice(0, index), premises));
		if (!point) {
			return yield* visit(index + 1, premises);
		}

		const value = yield* term(point.rhs);
		const remaining = premises.toSpliced(premises.indexOf(point.guard), 1);
		return yield* env.local(RM.upsertAt(S.Eq)(binder.name, value), visit(index + 1, remaining));
	}
}

function definition(binder: IVL.Binder, earlier: readonly IVL.Binder[], guards: readonly IVL.Guard[]) {
	const witness = { ...Patterns.Term.Var, name: binder.name };
	// A predicate on the defining side is still a dependency for Horn to account for.
	const outer = scoped(boundBy(earlier));
	return RA.findFirstMap((guard: IVL.Guard) => {
		const rhs = match(guard.formula)
			.with({ ...Equality, args: [witness, P._] }, ({ args }) => args[1])
			.with({ ...Equality, args: [P._, witness] }, ({ args }) => args[0])
			.otherwise(() => undefined);
		return rhs && isEqual(binder.sort, Build.sortOf(rhs)) && outer.term(rhs) ? O.some({ guard, rhs }) : O.none;
	})(guards);
}

function* simplifyGuard(guard: IVL.Guard) {
	return { ...guard, formula: yield* formula(guard.formula) };
}

export const { formula, term } = traversal("simplify");

export function* under<Row extends Eff.AnyAction, A>(bindings: Bindings, program: () => Eff.Eff<Row, A>) {
	const [result] = yield* Eff.with([env.handlers(bindings)], program);
	return result;
}

const structural = traversal("substitute");

export function substitute(input: IVL.Formula, bindings: Bindings): IVL.Formula {
	const [result] = Eff.run(() => structural.formula(input), [env.handlers(bindings)]);
	return result;
}

function traversal(mode: "simplify" | "substitute") {
	const arith = mode === "simplify" ? Arithmetic.reduce : Build.arith;
	return { formula, term };

	function* formula(input: IVL.Formula): Simplification<IVL.Formula> {
		return yield* match(input)
			.with(Patterns.Formula.Atom, function* ({ op, args, origin }) {
				return Build.atom(op, yield* term(args[0]), yield* term(args[1]), origin);
			})
			.with(Patterns.Formula.And, function* ({ values, origin }) {
				return Build.andWithOrigin(yield* Eff.traverse(values, formula), origin);
			})
			.with(Patterns.Formula.Or, function* ({ values, origin }) {
				return Build.orWithOrigin(yield* Eff.traverse(values, formula), origin);
			})
			.with(Patterns.Formula.Not, function* ({ value, origin }) {
				return Build.not(yield* formula(value), origin);
			})
			.with(Patterns.Formula.Implies, function* ({ left, right, origin }) {
				return Build.implies(yield* formula(left), yield* formula(right), origin);
			})
			.with(Patterns.Formula.Forall, Patterns.Formula.Exists, Patterns.Formula.True, Patterns.Formula.False, f => Eff.of(f))
			.exhaustive();
	}

	function* term(input: IVL.Term): Simplification<IVL.Term> {
		return yield* match(input)
			.with(Patterns.Term.Var, v => env.asks(bindings => bindings.get(v.name) ?? v))
			.with(Patterns.Term.Hole, function* (hole) {
				return mode === "substitute" ? hole : Build.hole(hole.kappa, yield* term(hole.arg));
			})
			.with(Patterns.Term.App, function* (app) {
				return { ...app, head: yield* term(app.head), args: yield* Eff.traverse(app.args, term) };
			})
			.with(Patterns.Term.Arith, function* ({ op, args, sort }) {
				return arith(op, yield* term(args[0]), yield* term(args[1]), sort);
			})
			.with(Patterns.Term.Modal, function* ({ value }) {
				return Build.modal(yield* term(value));
			})
			.with(Patterns.Term.Prop, function* ({ value }) {
				return Build.prop(yield* formula(value));
			})
			.with(Patterns.Term.Num, Patterns.Term.Str, Patterns.Term.Bool, Patterns.Term.Const, Patterns.Term.Row, t => Eff.of(t))
			.exhaustive();
	}
}
