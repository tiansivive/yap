import { describe, expect, it } from "vitest";
import { Build, DSL } from "../solver/ivl";
import { empty, extend, lookup, type Hypothesis } from "../solver/ivl/context";

const { x, y, int, eq, gt } = DSL;

describe("Logical levels", () => {
	it("retains the argument declaration when the result fixes its value", () => {
		const argument: Hypothesis = { binding: { tag: "Witness", binder: { name: "x", sort: Build.Int } }, premise: gt(x, int(0)) };
		const result: Hypothesis = { binding: { tag: "Witness", binder: { name: "y", sort: Build.Int } }, premise: eq(x, int(5)) };
		const outer = extend(empty, argument, () => 0);
		const inner = extend(outer, result, () => 0);

		expect(lookup(outer, argument.binding.binder)).toEqual({ binding: argument.binding, level: 0 });
		expect(lookup(inner, argument.binding.binder)).toEqual({
			binding: argument.binding,
			level: 0,
			role: { tag: "Definition", name: "x", rhs: int(5) },
		});
		expect(lookup(inner, result.binding.binder)).toEqual({ binding: result.binding, level: 1 });
	});

	it("resolves aliases in either orientation to the inner witness", () => {
		const argument: Hypothesis = { binding: { tag: "Witness", binder: { name: "x", sort: Build.Int } } };
		const outer = extend(empty, argument, () => 0);
		const binding = { tag: "Witness", binder: { name: "y", sort: Build.Int } } as const;
		const left = extend(outer, { binding, premise: eq(x, y) }, () => 0);
		const right = extend(outer, { binding, premise: eq(y, x) }, () => 0);
		const definition = { tag: "Definition", name: "y", rhs: x };

		expect(lookup(left, binding.binder)?.role).toEqual(definition);
		expect(lookup(right, binding.binder)?.role).toEqual(definition);
	});
});
