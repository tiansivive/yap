// Ground arithmetic shared by IVL simplification and solver preparation.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/vc-ir.md

import { match } from "ts-pattern";
import { Rational } from "../rational";
import { Build } from "./build";
import { Patterns } from "./patterns";
import type { IVL } from "./types";

export function reduce(op: IVL.ArithOp, left: IVL.Term, right: IVL.Term, sort: IVL.NumSort): IVL.Term {
	return match([left, right])
		.with([Patterns.Term.Num, Patterns.Term.Num], ([l, r]) => {
			const a = Rational.parse(l.value);
			const b = Rational.parse(r.value);
			const value = a && b && calculate(op, a, b);
			const literal = value && decimal(value, sort);
			return literal === undefined ? Build.arith(op, left, right, sort) : Build.num(literal, sort);
		})
		.otherwise(() => Build.arith(op, left, right, sort));
}

function calculate(op: IVL.ArithOp, left: Rational, right: Rational) {
	return match(op)
		.with("+", () => Rational.add(left, right))
		.with("-", () => Rational.sub(left, right))
		.with("*", () => Rational.mul(left, right))
		.with("/", () => (Rational.isZero(right) ? undefined : Rational.div(left, right)))
		.exhaustive();
}

function decimal(value: Rational, sort: IVL.NumSort) {
	return match(sort)
		.with(Patterns.Sort.Int, () => (Rational.isInteger(value) ? value.num.toString() : undefined))
		.with(Patterns.Sort.Real, () => Rational.decimal(value))
		.exhaustive();
}
