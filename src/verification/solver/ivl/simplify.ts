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
import { type Binding, boundBy, concrete, distinct, sameBinder, scoped } from "./scope";
import type { IVL } from "./types";

type Bindings = ReadonlyMap<string, IVL.Term>;
const env = Eff.reader<Bindings, "IVL.Env">("IVL.Env");
type Simplification<A> = Eff.Eff<Eff.Actions<typeof env>, A>;

type Scope = { bindings: readonly Binding[]; assumptions: readonly { param: IVL.Binder }[] };

export function* implication({ bindings, assumptions, guards, goal }: Scope & IVL.Implication) {
	// An opaque row or quantifier could hide a use of a witness after its equality disappears.
	const bound = boundBy(bindings);
	const scope = scoped(ref => ref.tag === "Hole" || bound(ref));
	if (!distinct(bindings) || !scope.formula(goal) || !guards.every(g => scope.formula(g.formula))) {
		return { guards, goal };
	}
	return yield* env.under(RM.empty, visit(0, guards));

	function* visit(index: number, premises: readonly IVL.Guard[]): Simplification<IVL.Implication> {
		const binding = bindings[index];
		if (!binding || !premises.length) {
			return { guards: yield* Eff.traverse(premises, guard), goal: yield* formula(goal) };
		}
		if (binding.tag === "Local" || assumptions.some(({ param }) => sameBinder(param, binding.binder))) {
			return yield* visit(index + 1, premises);
		}
		const point = O.toUndefined(definition(binding.binder, bindings.slice(0, index), premises));
		if (!point) {
			return yield* visit(index + 1, premises);
		}

		const value = yield* term(point.rhs);
		const remaining = premises.toSpliced(premises.indexOf(point.guard), 1);
		return yield* env.local(RM.upsertAt(S.Eq)(binding.binder.name, value), visit(index + 1, remaining));
	}

	function* guard(input: IVL.Guard) {
		return { ...input, formula: yield* formula(input.formula) };
	}
}

export const Run = {
	formula: (input: IVL.Formula, bindings: Bindings = RM.empty) => env.run(bindings, formula(input)),
	terms: (inputs: readonly IVL.Term[]) => env.run(RM.empty, Eff.traverse(inputs, term)),
};

export const { under } = env;

function definition(binder: IVL.Binder, earlier: readonly Binding[], guards: readonly IVL.Guard[]) {
	const equality = { ...Patterns.Formula.Atom, op: "=" } as const;
	const witness = { ...Patterns.Term.Var, name: binder.name };
	// Horn needs the guard v = κ(x) to see the dependency on κ even when v is unused elsewhere.
	const outer = concrete(boundBy(earlier));
	return RA.findFirstMap((guard: IVL.Guard) => {
		const rhs = match(guard.formula)
			.with({ ...equality, args: [witness, P._] }, ({ args }) => args[1])
			.with({ ...equality, args: [P._, witness] }, ({ args }) => args[0])
			.otherwise(() => undefined);
		return rhs && isEqual(binder.sort, Build.sortOf(rhs)) && outer.term(rhs) ? O.some({ guard, rhs }) : O.none;
	})(guards);
}

export function* formula(input: IVL.Formula): Simplification<IVL.Formula> {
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

export function* term(input: IVL.Term): Simplification<IVL.Term> {
	return yield* match(input)
		.with(Patterns.Term.Var, v => env.asks(bindings => bindings.get(v.name) ?? v))
		.with(Patterns.Term.Hole, function* (hole) {
			return Build.hole(hole.kappa, yield* term(hole.arg));
		})
		.with(Patterns.Term.App, function* (app) {
			return { ...app, head: yield* term(app.head), args: yield* Eff.traverse(app.args, term) };
		})
		.with(Patterns.Term.Arith, function* ({ op, args, sort }) {
			return Arithmetic.reduce(op, yield* term(args[0]), yield* term(args[1]), sort);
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
