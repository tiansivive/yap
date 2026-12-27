import { describe, expect, it } from "vitest";
import { Rational } from "../index";

describe("Rational", () => {
	it("normalizes fractions", () => {
		expect(Rational.of(4n, 6n)).toEqual(Rational.of(2n, 3n));
	});

	it("normalizes negative denominators", () => {
		expect(Rational.of(3n, -5n)).toEqual({ num: -3n, den: 5n });
	});

	it.each([
		["9007199254740993.25", 36028797018963973n, 4n, "9007199254740993.25"],
		["-1.25e-3", -1n, 800n, "-0.00125"],
		["+2.50E+2", 250n, 1n, "250"],
		["-.50", -1n, 2n, "-0.5"],
		["-0.00", 0n, 1n, "0"],
	] as const)("reads %s exactly and writes its canonical decimal", (literal, num, den, decimal) => {
		expect(Rational.parse(literal)).toEqual({ num, den });
		expect(Rational.decimal({ num, den })).toBe(decimal);
	});

	it("reads numbers displayed in exponent notation", () => {
		expect(Rational.from(1.25e-7)).toEqual({ num: 1n, den: 8000000n });
		expect(Rational.from(1e21)).toEqual({ num: 10n ** 21n, den: 1n });
	});

	it("reads the exact decimal produced by repeated squaring", () => {
		const numerator = 9123456789012347n ** 512n;
		const digits = numerator.toString().padStart(8192, "0");
		expect(Rational.parse(`0.${digits}`)).toEqual({ num: numerator, den: 10n ** 8192n });
	});

	it.each(["", "+", ".", "e10", "1/2", "1e-", "1.2.3", " 1", "NaN", "Infinity", "1e999999999", "1e-999999999"])(
		"leaves unsupported literal %j unresolved",
		text => {
			expect(Rational.parse(text)).toBeUndefined();
		},
	);

	it("keeps recurring decimals in fractional form for traces", () => {
		const value = Rational.of(1n, 6n);
		expect(Rational.decimal(value)).toBeUndefined();
		expect(Rational.toString(value)).toBe("1/6");
	});

	it("adds rationals", () => {
		expect(Rational.add(Rational.of(1n, 3n), Rational.of(1n, 6n))).toEqual(Rational.of(1n, 2n));
	});

	it("compares rationals", () => {
		expect(Rational.lt(Rational.of(1n, 3n), Rational.of(1n, 2n))).toBe(true);
		expect(Rational.gt(Rational.of(2n, 3n), Rational.of(1n, 2n))).toBe(true);
	});

	it("computes floor and ceil", () => {
		expect(Rational.floor(Rational.of(7n, 3n))).toEqual(Rational.of(2n));
		expect(Rational.ceil(Rational.of(7n, 3n))).toEqual(Rational.of(3n));
	});

	it("computes floor and ceil for negatives", () => {
		expect(Rational.floor(Rational.of(-7n, 3n))).toEqual(Rational.of(-3n));
		expect(Rational.ceil(Rational.of(-7n, 3n))).toEqual(Rational.of(-2n));
	});
});
