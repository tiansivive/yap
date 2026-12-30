import { describe, expect, it } from "vitest";
import { DSL } from "../solver/ivl";
import { extend, lookup } from "../solver/ivl/context";
import { context, hole, solve, witness } from "./constraints";

const { x, y, int, eq, gt } = DSL;

describe("Logical levels", () => {
	it("retains the argument declaration when the result fixes its value", () => {
		const argument = witness("x", gt(x, int(0)));
		const result = witness("y", eq(x, int(5)));
		const outer = context(argument);
		const inner = extend(outer, result, () => 0);

		expect(lookup(outer, argument.binding.binder)).toEqual({ binding: argument.binding, level: 0 });
		expect(lookup(inner, argument.binding.binder)).toEqual({
			binding: argument.binding,
			level: 0,
			role: { tag: "Definition", name: "x", rhs: int(5) },
		});
		expect(lookup(inner, result.binding.binder)).toEqual({ binding: result.binding, level: 1 });
	});

	it.each([eq(x, y), eq(y, x)])("resolves aliases in either orientation to the inner witness ($#)", premise => {
		const inner = witness("y", premise);
		const scope = context(witness("x"), inner);
		expect(lookup(scope, inner.binding.binder)?.role).toEqual({ tag: "Definition", name: "y", rhs: x });
	});

	it.each([hole(2, y), eq(y, int(5))])("keeps a reference outside its scope unresolved when a later binder has the same name ($#)", premise => {
		const valid = { context: context(witness("x", hole(1, x))), goal: gt(x, int(0)) };
		const invalid = { context: context(witness("x", premise), witness("y")), goal: gt(y, int(0)) };
		expect(solve([valid, invalid]).size).toBe(0);
	});
});
