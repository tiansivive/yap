// Simplify open IVL terms and formulas under scoped definitions.
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import * as Eff from "@yap/utils/effects";
import * as RM from "fp-ts/ReadonlyMap";
import { match } from "ts-pattern";
import * as Arithmetic from "./arithmetic";
import { Build } from "./build";
import { Patterns } from "./patterns";
import type { IVL } from "./types";

export type Result<A> = { value: A; refs: readonly Reference[] };
type Reference = Extract<IVL.Term, { tag: "Var" | "Hole" | "Row" }> | Extract<IVL.Formula, { tag: "Forall" | "Exists" }>;
export type Definition = { rhs: IVL.Term };
type Bindings = ReadonlyMap<string, Definition | Result<IVL.Term>>;
const env = Eff.reader<Bindings, "IVL.Env">("IVL.Env");
type Simplification<A> = Eff.Eff<Eff.Actions<typeof env>, Result<A>>;

function* formula(input: IVL.Formula): Simplification<IVL.Formula> {
	return yield* match(input)
		.with(Patterns.Formula.Atom, function* ({ op, args, origin }) {
			const left = yield* term(args[0]);
			const right = yield* term(args[1]);
			return reduced(Build.atom(op, left.value, right.value, origin), [left, right]);
		})
		.with(Patterns.Formula.And, Patterns.Formula.Or, function* ({ tag, values, origin }) {
			const parts = yield* Eff.traverse(values, formula);
			const build = tag === "And" ? Build.andWithOrigin : Build.orWithOrigin;
			return reduced(
				build(
					parts.map(p => p.value),
					origin,
				),
				parts,
			);
		})
		.with(Patterns.Formula.Not, function* ({ value, origin }) {
			const inner = yield* formula(value);
			return reduced(Build.not(inner.value, origin), [inner]);
		})
		.with(Patterns.Formula.Implies, function* ({ left, right, origin }) {
			const premise = yield* formula(left);
			const conclusion = yield* formula(right);
			return reduced(Build.implies(premise.value, conclusion.value, origin), [premise, conclusion]);
		})
		.with(Patterns.Formula.Forall, Patterns.Formula.Exists, value => Eff.of({ value, refs: [value] }))
		.with(Patterns.Formula.True, Patterns.Formula.False, value => Eff.of({ value, refs: [] }))
		.exhaustive();
}

// A Boolean reduction can erase an entire operand, including every variable and hole in it.
function reduced(value: IVL.Formula, parts: readonly Result<unknown>[]): Result<IVL.Formula> {
	return { value, refs: value.tag === "True" || value.tag === "False" ? [] : parts.flatMap(part => part.refs) };
}

function* term(input: IVL.Term): Simplification<IVL.Term> {
	return yield* match(input)
		.with(Patterns.Term.Var, function* (variable): Simplification<IVL.Term> {
			const binding = yield* env.asks(bindings => bindings.get(variable.name));
			if (!binding) {
				return { value: variable, refs: [variable] };
			}
			return "rhs" in binding ? yield* term(binding.rhs) : binding;
		})
		.with(Patterns.Term.Hole, function* (hole) {
			const arg = yield* term(hole.arg);
			const captured = yield* Eff.traverse([...hole.env], function* ([level, actual]) {
				return [level, (yield* term(actual)).value] as const;
			});
			const value = Build.hole(hole.kappa, arg.value, new Map(captured));
			return { value, refs: arg.refs.concat(value) };
		})
		.with(Patterns.Term.App, function* (app) {
			const head = yield* term(app.head);
			const args = yield* Eff.traverse(app.args, term);
			return { value: { ...app, head: head.value, args: args.map(arg => arg.value) }, refs: head.refs.concat(args.flatMap(arg => arg.refs)) };
		})
		.with(Patterns.Term.Arith, function* ({ op, args, sort }) {
			const left = yield* term(args[0]);
			const right = yield* term(args[1]);
			return { value: Arithmetic.reduce(op, left.value, right.value, sort), refs: left.refs.concat(right.refs) };
		})
		.with(Patterns.Term.Modal, function* ({ value }) {
			const inner = yield* term(value);
			return { value: Build.modal(inner.value), refs: inner.refs };
		})
		.with(Patterns.Term.Prop, function* ({ value }) {
			const inner = yield* formula(value);
			return { value: Build.prop(inner.value), refs: inner.refs };
		})
		.with(Patterns.Term.Row, value => Eff.of({ value, refs: [value] }))
		.with(Patterns.Term.Num, Patterns.Term.Str, Patterns.Term.Bool, Patterns.Term.Const, value => Eff.of({ value, refs: [] }))
		.exhaustive();
}

export const Run = {
	formula(input: IVL.Formula, bindings: ReadonlyMap<string, IVL.Term> = RM.empty) {
		// In κ(x + 1), the x in the argument belongs to the caller. Evaluate all arguments before binding the formal parameters.
		const values = RM.map(inspect)(bindings);
		return Eff.run(() => formula(input), [env.handlers(values)])[0].value;
	},
	terms(inputs: readonly IVL.Term[]) {
		const [results] = Eff.run(() => Eff.traverse(inputs, term), [env.handlers(RM.empty)]);
		return results.map(result => result.value);
	},
};

export function inspect(input: IVL.Term) {
	return Eff.run(() => term(input), [env.handlers(RM.empty)])[0];
}

export function reduce(input: IVL.Formula, definitions: ReadonlyMap<string, Definition>) {
	return Eff.run(() => formula(input), [env.handlers(definitions)])[0];
}
