import { describe, expect, it, onTestFinished } from "vitest";
import { Build, DSL, type IVL } from "../solver/ivl";
import * as Simplify from "../solver/ivl/simplify";

const { add, eq, gt, int, mul, x, y } = DSL;

describe("Simplifying open IVL", () => {
	it.sequential.each([true, false])("reduces the argument of an open predicate with Build.simplify = %s", enabled => {
		const initial = Build.simplify;
		onTestFinished(() => {
			Build.simplify = initial;
		});
		Build.simplify = enabled;

		const argument = mul(add(x, int(1)), int(2));
		const goal = eq(Build.hole(7, argument), Build.bool(true), "goal");
		expect(Simplify.Run.formula(goal, new Map([["x", int(5)]]))).toEqual(eq(Build.hole(7, int(12)), Build.bool(true), "goal"));
	});

	it("keeps full applications, modalities and free variables for readback", () => {
		const sort = Build.fn([Build.Int, Build.Bool], Build.Int);
		const head = Build.const_("f", sort);
		const outer = Build.var_("outer", Build.Int);
		const argument = Build.modal(Build.prop(gt(x, outer, "argument")));
		const app = Build.app(Build.var_("callee", sort), [x, argument], Build.Int, [0]);
		const input = eq({ ...app, icit: "Implicit" }, outer, "goal");
		const result = Simplify.Run.formula(
			input,
			new Map([
				["callee", head],
				["x", y],
			]),
		);

		const expected = Build.app(head, [y, Build.modal(Build.prop(gt(y, outer, "argument")))], Build.Int, [0]);
		expect(result).toEqual(eq({ ...expected, icit: "Implicit" }, outer, "goal"));
	});

	it("keeps division by zero and open arithmetic as terms", () => {
		const input = eq(Build.arith("/", int(1), x, Build.Int), add(x, y));
		expect(Simplify.Run.formula(input, new Map([["x", int(0)]]))).toEqual(eq(Build.arith("/", int(1), int(0), Build.Int), add(int(0), y)));
	});

	it("keeps a nonterminating quotient and a fractional integer division symbolic", () => {
		const third = Build.arith("/", Build.num(1, Build.Real), Build.num(3, Build.Real), Build.Real);
		const half = Build.arith("/", int(1), int(2), Build.Int);
		const goal = eq(Build.app("f", [third, half], Build.Int), x);
		expect(Simplify.Run.formula(goal)).toEqual(goal);
	});

	it("compares decimal literals exactly beyond machine precision", () => {
		const lower = Build.num("9007199254740992", Build.Int);
		const upper = Build.num("9007199254740993", Build.Int);
		expect(eq(lower, upper)).toEqual(DSL.F);
		expect(gt(upper, lower)).toEqual(DSL.T);
	});

	it("keeps an argument in the caller's scope when a formal has the same name", () => {
		const argument = add(x, int(1));
		const parameters = new Map([
			["x", argument],
			["y", x],
		]);
		expect(Simplify.Run.formula(gt(x, y), parameters)).toEqual(gt(argument, x));
	});

	it("keeps references only for operands that survive simplification", () => {
		const flag = eq(Build.hole(2, x), Build.bool(true));
		const guard: IVL.Formula = { tag: "Or", values: [flag, eq(y, int(5))] };
		const result = Simplify.reduce(guard, new Map([["y", { rhs: int(5) }]]));
		expect(result).toEqual({ value: DSL.T, refs: [] });
	});

	it("reduces arithmetic after looking up a binding", () => {
		const definitions = new Map([["x", { rhs: int(5) }]]);
		const result = Simplify.reduce(eq(add(x, int(1)), y), definitions);
		expect(result).toEqual({ value: eq(int(6), y), refs: [y] });
	});
});
