// Simplify open IVL terms and formulas under scoped definitions.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as Eff from "@yap/utils/effects";
import { match } from "ts-pattern";
import * as Arithmetic from "./arithmetic";
import { Build } from "./build";
import { Patterns } from "./patterns";
import type { IVL } from "./types";

type Bindings = ReadonlyMap<string, IVL.Term>;
const env = Eff.reader<Bindings, "IVL.Env">("IVL.Env");
type Simplification<A> = Eff.Eff<Eff.Actions<typeof env>, A>;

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
