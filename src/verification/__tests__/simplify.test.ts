import * as Eff from "@yap/utils/effects";
import { describe, expect, it, onTestFinished } from "vitest";
import { Build, DSL, type IVL } from "../solver/ivl";
import * as Simplify from "../solver/ivl/simplify";
import { Substitute } from "../solver/ivl/substitute";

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
		expect(simplify(goal, new Map([["x", int(5)]]))).toEqual(eq(Build.hole(7, int(12)), Build.bool(true), "goal"));
	});

	it("keeps full applications, modalities and the levels of free variables for readback", () => {
		const sort = Build.fn([Build.Int, Build.Bool], Build.Int);
		const head = Build.const_("f", sort);
		const outer = Build.var_("outer", Build.Int, 0);
		const argument = Build.modal(Build.prop(gt(x, outer, "argument")));
		const app = Build.app(Build.var_("callee", sort), [x, argument], Build.Int, [0]);
		const input = eq({ ...app, icit: "Implicit" }, outer, "goal");
		const result = simplify(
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
		expect(simplify(input, new Map([["x", int(0)]]))).toEqual(eq(Build.arith("/", int(1), int(0), Build.Int), add(int(0), y)));
	});

	it("keeps a nonterminating quotient and a fractional integer division symbolic", () => {
		const third = Build.arith("/", Build.num(1, Build.Real), Build.num(3, Build.Real), Build.Real);
		const half = Build.arith("/", int(1), int(2), Build.Int);
		const goal = eq(Build.app("f", [third, half], Build.Int), x);
		expect(simplify(goal, new Map())).toEqual(goal);
	});

	it("compares decimal literals exactly beyond machine precision", () => {
		const lower = Build.num("9007199254740992", Build.Int);
		const upper = Build.num("9007199254740993", Build.Int);
		expect(eq(lower, upper)).toEqual(DSL.F);
		expect(gt(upper, lower)).toEqual(DSL.T);
	});

	it("preserves structural substitution for existing solver clients", () => {
		const input = eq(add(x, int(1)), y);
		expect(Substitute.formula(input, new Map([["x", int(5)]]))).toEqual(eq(add(int(5), int(1)), y));
	});
});

function simplify(input: IVL.Formula, bindings: ReadonlyMap<string, IVL.Term>) {
	const [result] = Eff.run(() => Simplify.under(bindings, () => Simplify.formula(input)), []);
	return result;
}
