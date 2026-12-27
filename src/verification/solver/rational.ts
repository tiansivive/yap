// IVL simplification and the solver share exact rational arithmetic.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/arithmetic-theory.md

import { tailRec } from "fp-ts/ChainRec";
import * as E from "fp-ts/Either";
import { match } from "ts-pattern";

export type Rational = {
	readonly num: bigint;
	readonly den: bigint;
};

const DECIMAL_BASE = 10n;
// A short exponent can request a power of ten far larger than the literal itself.
const MAX_EXPONENT = 10_000;

const abs = (n: bigint): bigint => (n < 0n ? -n : n);

const gcd = (a: bigint, b: bigint): bigint => tailRec<[bigint, bigint], bigint>([abs(a), abs(b)], ([x, y]) => (y === 0n ? E.right(x) : E.left([y, x % y])));

export const Rational = {
	of: (num: bigint, den: bigint = 1n): Rational =>
		match(den)
			.with(0n, () => {
				throw new Error("Division by zero in Rational");
			})
			.otherwise(d => {
				const sign = d < 0n ? -1n : 1n;
				const g = gcd(num, d);
				return { num: (sign * num) / g, den: (sign * d) / g };
			}),

	from: (n: number): Rational => {
		const value = Rational.parse(n.toString());
		if (!value) {
			throw new Error("Rational.from expects a finite number");
		}
		return value;
	},

	parse: (text: string): Rational | undefined => {
		const parts = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
		if (!parts) {
			return undefined;
		}
		const [, sign, whole, fraction = "", exponent = "0"] = parts;
		const power = Number(exponent);
		if ((!whole && !fraction) || Math.abs(power) > MAX_EXPONENT) {
			return undefined;
		}
		const digits = BigInt(`${sign}${whole}${fraction}`);
		const scale = power - fraction.length;
		return scale < 0 ? Rational.of(digits, DECIMAL_BASE ** BigInt(-scale)) : Rational.of(digits * DECIMAL_BASE ** BigInt(scale));
	},

	decimal: (value: Rational): string | undefined => {
		if (Rational.isInteger(value)) {
			return value.num.toString();
		}

		// A terminating decimal has a reduced denominator of the form 2^a · 5^b.
		// Its bit length bounds both exponents, so one divisibility check suffices.
		const places = value.den.toString(2).length;
		const unit = DECIMAL_BASE ** BigInt(places);
		if (unit % value.den !== 0n) {
			return undefined;
		}

		const digits = (abs(value.num) * (unit / value.den)).toString().padStart(places + 1, "0");
		const sign = Rational.isNegative(value) ? "-" : "";
		const fraction = digits.slice(-places).replace(/0+$/, "");
		return `${sign}${digits.slice(0, -places)}.${fraction}`;
	},

	zero: { num: 0n, den: 1n } satisfies Rational,
	one: { num: 1n, den: 1n } satisfies Rational,
	minusOne: { num: -1n, den: 1n } satisfies Rational,

	add: (a: Rational, b: Rational): Rational => Rational.of(a.num * b.den + b.num * a.den, a.den * b.den),
	sub: (a: Rational, b: Rational): Rational => Rational.of(a.num * b.den - b.num * a.den, a.den * b.den),
	mul: (a: Rational, b: Rational): Rational => Rational.of(a.num * b.num, a.den * b.den),
	div: (a: Rational, b: Rational): Rational => Rational.of(a.num * b.den, a.den * b.num),
	neg: (a: Rational): Rational => ({ num: -a.num, den: a.den }),

	lt: (a: Rational, b: Rational): boolean => a.num * b.den < b.num * a.den,
	leq: (a: Rational, b: Rational): boolean => a.num * b.den <= b.num * a.den,
	eq: (a: Rational, b: Rational): boolean => a.num === b.num && a.den === b.den,
	gt: (a: Rational, b: Rational): boolean => Rational.lt(b, a),
	geq: (a: Rational, b: Rational): boolean => Rational.leq(b, a),

	isZero: (a: Rational): boolean => a.num === 0n,
	isPositive: (a: Rational): boolean => a.num > 0n,
	isNegative: (a: Rational): boolean => a.num < 0n,
	isInteger: (a: Rational): boolean => a.den === 1n,

	floor: (a: Rational): Rational => {
		const q = a.num / a.den;
		return a.num < 0n && a.num % a.den !== 0n ? Rational.of(q - 1n) : Rational.of(q);
	},

	ceil: (a: Rational): Rational => {
		const q = a.num / a.den;
		return a.num > 0n && a.num % a.den !== 0n ? Rational.of(q + 1n) : Rational.of(q);
	},

	toString: (a: Rational): string => (a.den === 1n ? `${a.num}` : `${a.num}/${a.den}`),
};
