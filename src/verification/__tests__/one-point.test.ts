import { describe, expect, it } from "vitest";
import { Build, DSL } from "../solver/ivl";
import { simplify } from "./constraints";

const { a, b, x, y, add, mul, int, eq, gt } = DSL;
const outer = { name: "x", sort: Build.Int, level: 0 };
const witness = { name: "y", sort: Build.Int };
const scope = { binders: [outer, witness], assumptions: [] };

describe("One-point simplification", () => {
	it("preserves decimal equality when a real witness becomes concrete", () => {
		const real = (value: string) => Build.num(value, Build.Real);
		const v = Build.var_("v", Build.Real);
		const binders = [{ name: "v", sort: Build.Real }];
		const guards = [{ formula: eq(v, real("0.2")) }];
		const goal = eq(Build.arith("+", v, real("0.1"), Build.Real), real("0.3"), "decimal");
		expect(simplify({ binders, assumptions: [], guards, goal })).toEqual({ guards: [], goal: Build.true_("decimal") });
	});

	it("interprets dependent witnesses in binder order under an open predicate", () => {
		const binders = [outer, { name: "a", sort: Build.Int }, { name: "b", sort: Build.Int }];
		const guards = [{ formula: eq(mul(a, int(2)), b) }, { formula: eq(a, add(x, int(1))) }];
		const goal = eq(Build.hole(7, b), Build.bool(true), "call");
		const clause = { binders, assumptions: [], guards, goal };

		expect(simplify(clause)).toEqual({
			guards: [],
			goal: eq(Build.hole(7, mul(add(x, int(1)), int(2))), Build.bool(true), "call"),
		});
	});

	it("simplifies earlier guards and retains the second equality and its scope", () => {
		const guards = [{ formula: gt(y, int(0), "positive"), declaredAt: 1 }, { formula: eq(y, x) }, { formula: eq(y, int(1), "branch"), declaredAt: 2 }];
		expect(simplify({ ...scope, guards, goal: gt(y, int(5), "goal") })).toEqual({
			guards: [
				{ formula: gt(x, int(0), "positive"), declaredAt: 1 },
				{ formula: eq(x, int(1), "branch"), declaredAt: 2 },
			],
			goal: gt(x, int(5), "goal"),
		});
	});

	it("matches a witness by name and sort even when its occurrence shares a lexical level", () => {
		const local = Build.var_("x", Build.Int, 0);
		const use = Build.var_("y", Build.Int, 0);
		const guards = [{ formula: eq(local, int(3)) }, { formula: eq(local, use) }];
		expect(simplify({ ...scope, guards, goal: gt(use, int(1)) })).toEqual({
			guards: [{ formula: eq(local, int(3)) }],
			goal: gt(local, int(1)),
		});
	});

	it("keeps predicate parameters available for abstraction", () => {
		const assumptions = [{ kappa: 1, param: witness }];
		const guards = [{ formula: eq(y, x) }];
		const goal = gt(y, int(0));
		expect(simplify({ ...scope, assumptions, guards, goal })).toEqual({ guards, goal });
	});

	it.each([
		{ name: "self-reference", formula: eq(y, add(y, int(1))) },
		{ name: "a later binder", formula: eq(y, add(a, int(1))) },
		{ name: "a sort mismatch", formula: eq(y, Build.str("config")) },
		{ name: "a negated equality", formula: Build.not(eq(y, x)) },
	])("preserves a guard containing $name", ({ formula }) => {
		const binders = scope.binders.concat({ name: "a", sort: Build.Int });
		const guards = [{ formula }];
		const goal = gt(y, int(5));
		expect(simplify({ binders, assumptions: [], guards, goal })).toEqual({ guards, goal });
	});

	it.each([
		{ name: "duplicate names", binders: [witness, witness], goal: gt(y, int(0)) },
		{ name: "a nested quantifier", binders: [witness], goal: Build.exists([outer], gt(y, x)) },
		{ name: "a row", binders: [witness], goal: eq(Build.row(Build.rowExtend("key", y, Build.rowEmpty), Build.Row), Build.row(Build.rowEmpty, Build.Row)) },
	])("keeps the defining guard intact for $name", ({ binders, goal }) => {
		const guards = [{ formula: eq(y, int(5)) }];
		expect(simplify({ binders, assumptions: [], guards, goal })).toEqual({ guards, goal });
	});

	it("confines ground reductions to the implication that binds the witness", () => {
		const binders = [{ name: "x", sort: Build.Int }, witness];
		const guards = [{ formula: eq(x, int(5)) }, { formula: eq(y, add(x, int(1))) }];
		const goal = eq(Build.hole(7, mul(y, int(2))), Build.bool(true));
		expect(simplify({ binders, assumptions: [], guards, goal })).toEqual({
			guards: [],
			goal: eq(Build.hole(7, int(12)), Build.bool(true)),
		});
		expect(simplify({ binders, assumptions: [], guards: [], goal })).toEqual({ guards: [], goal });
	});
});
