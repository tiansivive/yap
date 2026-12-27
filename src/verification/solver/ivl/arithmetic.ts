// Ground arithmetic shared by IVL simplification and solver preparation.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/vc-ir.md

import { match } from "ts-pattern";
import { Build } from "./build";
import { Patterns } from "./patterns";
import type { IVL } from "./types";

export function reduce(op: IVL.ArithOp, left: IVL.Term, right: IVL.Term, sort: IVL.NumSort): IVL.Term {
	return match([left, right])
		.with([Patterns.Term.Num, Patterns.Term.Num], ([l, r]) => {
			const value = calculate(op, Number(l.value), Number(r.value));
			return Number.isNaN(value) ? Build.arith(op, left, right, sort) : Build.num(value, sort);
		})
		.otherwise(() => Build.arith(op, left, right, sort));
}

function calculate(op: IVL.ArithOp, left: number, right: number) {
	return match(op)
		.with("+", () => left + right)
		.with("-", () => left - right)
		.with("*", () => left * right)
		.with("/", () => (right !== 0 ? left / right : NaN))
		.exhaustive();
}
