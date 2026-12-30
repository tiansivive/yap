// Simplify open IVL terms and formulas under scoped definitions.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as Eff from "@yap/utils/effects";
import * as RM from "fp-ts/ReadonlyMap";
import * as S from "fp-ts/string";
import { match } from "ts-pattern";
import * as Arithmetic from "./arithmetic";
import { Build } from "./build";
import { Patterns } from "./patterns";
import { type Constraint, type Context, type Definition, type Guard, guards, lookup } from "./context";
import { open } from "./scope";
import type { IVL } from "./types";

type Bindings = ReadonlyMap<string, IVL.Term>;
export const env = Eff.reader<Bindings, "IVL.Env">("IVL.Env");
type Simplification<A> = Eff.Eff<Eff.Actions<typeof env>, A>;

export type Implication = { guards: readonly Guard[]; goal: IVL.Formula };

export function* implication({ context, goal }: Constraint): Simplification<Implication> {
	const premises = [...guards(context)];
	// A row or nested quantifier can still contain the witness after we remove its equality.
	if (context.issue || !open(v => !!lookup(context, v)).formula(goal)) {
		return { guards: premises, goal };
	}

	// If a child assumes κ(x), Horn needs x as its parameter. Its original
	// equality then stays in the implication as a condition on x.
	const remaining = premises.filter(({ definition }) => !definition || context.variables.get(definition.name)?.role !== definition);
	return yield* onePoint(context, context.variables, conclude(remaining, goal));
}

// Each parent wraps its child's computation. For x = 5 and y = x + 1,
// this puts x in the Reader before we evaluate the expression for y.
function onePoint(scope: Context, variables: Context["variables"], body: Simplification<Implication>): Simplification<Implication> {
	if (scope.tag === "Empty") {
		return body;
	}
	const role = variables.get(scope.hypothesis.binding.binder.name)?.role;
	return onePoint(scope.parent, variables, role?.tag === "Definition" ? bind(role, body) : body);
}

function* bind({ name, rhs }: Definition, body: Simplification<Implication>) {
	const value = yield* term(rhs);
	return yield* env.local(RM.upsertAt(S.Eq)(name, value), body);
}

function* conclude(remaining: readonly Guard[], goal: IVL.Formula) {
	const premises = yield* Eff.traverse(remaining, function* ({ owner, formula: premise }) {
		return { owner, formula: yield* formula(premise) };
	});
	return { guards: premises, goal: yield* formula(goal) };
}

export const Run = {
	formula: (input: IVL.Formula, bindings: Bindings = RM.empty) => Eff.run(() => formula(input), [env.handlers(bindings)])[0],
	terms: (inputs: readonly IVL.Term[]) => Eff.run(() => Eff.traverse(inputs, term), [env.handlers(RM.empty)])[0],
};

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
