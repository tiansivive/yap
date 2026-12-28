// Check the variable scope of quantifier-free IVL (Intermediate Verification Language).
// https://github.com/tiansivive/z-yap/blob/main/zettels/refinement-inference.md

import { isEqual, uniqBy } from "lodash";
import { match } from "ts-pattern";
import { Patterns } from "./patterns";
import type { IVL } from "./types";

type Reference = Extract<IVL.Term, { tag: "Var" | "Hole" }>;

export const concrete = (accepts: (variable: IVL.Binder) => boolean) => scoped(ref => ref.tag === "Var" && accepts(ref));

export function scoped(accepts: (reference: Reference) => boolean) {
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

export const boundBy = (binders: readonly IVL.Binder[]) => (v: IVL.Binder) => binders.some(b => sameBinder(b, v));

// A witness introduced by subtyping can acquire a level at a use site, so its name and sort identify it across occurrences.
export const sameBinder = (a: IVL.Binder, b: IVL.Binder) => a.name === b.name && isEqual(a.sort, b.sort);

export const distinct = (binders: readonly IVL.Binder[]) => uniqBy(binders, b => b.name).length === binders.length;
