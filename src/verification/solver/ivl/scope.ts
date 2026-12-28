// Check the variable scope of quantifier-free IVL (Intermediate Verification Language).
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import { isEqual, uniqBy } from "lodash";
import { match } from "ts-pattern";
import { Patterns } from "./patterns";
import type { IVL } from "./types";

export type Binding = { tag: "Local"; binder: IVL.Binder; level: number } | { tag: "Witness"; binder: IVL.Binder };

type Reference = Extract<IVL.Term, { tag: "Var" | "Hole" }>;

export const concrete = (accepts: (variable: IVL.Binder) => boolean) => scoped(ref => ref.tag === "Var" && accepts(ref));

export function open(bindings: readonly Binding[]) {
	const bound = boundBy(bindings);
	return scoped(ref => ref.tag === "Hole" || bound(ref));
}

function scoped(accepts: (reference: Reference) => boolean) {
	return { formula, term };

	function formula(input: IVL.Formula): boolean {
		return match(input)
			.with(Patterns.Formula.And, Patterns.Formula.Or, ({ values }) => values.every(formula))
			.with(Patterns.Formula.Not, ({ value }) => formula(value))
			.with(Patterns.Formula.Implies, ({ left, right }) => formula(left) && formula(right))
			.with(Patterns.Formula.Atom, ({ args }) => args.every(term))
			.with(Patterns.Formula.True, Patterns.Formula.False, () => true)
			.with(Patterns.Formula.Forall, Patterns.Formula.Exists, () => false)
			.exhaustive();
	}

	function term(input: IVL.Term): boolean {
		return match(input)
			.with(Patterns.Term.Var, accepts)
			.with(Patterns.Term.Modal, ({ value }) => term(value))
			.with(Patterns.Term.Prop, ({ value }) => formula(value))
			.with(Patterns.Term.App, ({ head, args }) => term(head) && args.every(term))
			.with(Patterns.Term.Arith, ({ args }) => args.every(term))
			.with(Patterns.Term.Num, Patterns.Term.Str, Patterns.Term.Bool, Patterns.Term.Const, () => true)
			.with(Patterns.Term.Hole, hole => accepts(hole) && term(hole.arg))
			.with(Patterns.Term.Row, () => false)
			.exhaustive();
	}
}

export const boundBy = (bindings: readonly Binding[]) => (v: IVL.Binder) => bindings.some(({ binder }) => sameBinder(binder, v));

export const sameBinder = (a: IVL.Binder, b: IVL.Binder) => a.name === b.name && isEqual(a.sort, b.sort);

export const distinct = (bindings: readonly Binding[]) => uniqBy(bindings, b => b.binder.name).length === bindings.length;
