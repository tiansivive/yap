import { describe, expect, it } from "vitest";
import { Build, DSL } from "../solver/ivl";
import { simplify, witness } from "./constraints";

const { a, b, x, y, add, mul, int, eq, gt } = DSL;
const outer = { tag: "Local", binder: { name: "x", sort: Build.Int }, level: 0 } as const;
const scope = { bindings: [outer, witness("y")], assumptions: [] };

describe("One-point simplification", () => {
	it("uses an equality on the result to simplify the argument's guard and goal", () => {
		const bindings = [witness("x"), witness("r")];
		const guards = [{ formula: DSL.lt(x, int(8)) }, { formula: eq(x, int(5)) }];
		const goal = gt(x, int(0));
		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({ guards: [{ formula: DSL.T }], goal: DSL.T });
	});

	it("retains the dependence of y on x in a child that assumes a predicate of x", () => {
		const bindings = [witness("x"), witness("y")];
		const guards = [{ formula: eq(x, int(5)) }, { formula: eq(y, add(x, int(1))) }];
		const goal = gt(y, int(3));
		const parent = { bindings, guards, assumptions: [], goal };
		const assumptions = [{ kappa: 1, param: bindings[0].binder, createdAt: 0 }];
		const child = { ...parent, bindings: bindings.concat(witness("r")), assumptions };

		expect(simplify(parent)).toEqual({ guards: [], goal: DSL.T });
		expect(simplify(child)).toEqual({ guards: [{ formula: eq(x, int(5)) }], goal: gt(add(x, int(1)), int(3)) });
		expect(simplify(parent)).toEqual({ guards: [], goal: DSL.T });
	});

	it("preserves decimal equality when a real witness becomes concrete", () => {
		const real = (value: string) => Build.num(value, Build.Real);
		const v = Build.var_("v", Build.Real);
		const bindings = [witness("v", Build.Real)];
		const guards = [{ formula: eq(v, real("0.2")) }];
		const goal = eq(Build.arith("+", v, real("0.1"), Build.Real), real("0.3"), "decimal");
		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({ guards: [], goal: Build.true_("decimal") });
	});

	it("interprets dependent witnesses in binder order under an open predicate", () => {
		const bindings = [outer, witness("a"), witness("b")];
		const guards = [{ formula: eq(mul(a, int(2)), b) }, { formula: eq(a, add(x, int(1))) }];
		const goal = eq(Build.hole(7, b), Build.bool(true), "call");
		const clause = { bindings, assumptions: [], guards, goal };

		expect(simplify(clause)).toEqual({
			guards: [],
			goal: eq(Build.hole(7, mul(add(x, int(1)), int(2))), Build.bool(true), "call"),
		});
	});

	it("substitutes an open predicate into the remaining premise and goal", () => {
		const bindings = [outer, witness("flag", Build.Bool)];
		const flag = Build.var_("flag", Build.Bool);
		const predicate = Build.hole(2, x);
		const guards = [{ formula: eq(Build.hole(3, flag), Build.bool(true)) }, { formula: eq(predicate, flag) }];
		const goal = eq(Build.hole(4, flag), Build.bool(true));

		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({
			guards: [{ formula: eq(Build.hole(3, predicate), Build.bool(true)) }],
			goal: eq(Build.hole(4, predicate), Build.bool(true)),
		});
	});

	it.each(["flag", "later"])("preserves a definition when the predicate argument refers to %s", name => {
		const bindings = [witness("flag", Build.Bool), witness("later", Build.Bool)];
		const flag = Build.var_("flag", Build.Bool);
		const guards = [{ formula: eq(flag, Build.hole(2, Build.var_(name, Build.Bool))) }];
		const goal = eq(flag, Build.bool(true));
		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({ guards, goal });
	});

	it("simplifies earlier guards and retains the second equality and its scope", () => {
		const guards = [{ formula: gt(y, int(0), "positive"), declaredBy: outer.binder }, { formula: eq(y, x) }, { formula: eq(y, int(1), "branch") }];
		expect(simplify({ ...scope, guards, goal: gt(y, int(5), "goal") })).toEqual({
			guards: [{ formula: gt(x, int(0), "positive"), declaredBy: outer.binder }, { formula: eq(x, int(1), "branch") }],
			goal: gt(x, int(5), "goal"),
		});
	});

	it("eliminates the witness and preserves the local's equality", () => {
		const guards = [{ formula: eq(x, int(3)) }, { formula: eq(x, y) }];
		expect(simplify({ ...scope, guards, goal: gt(y, int(1)) })).toEqual({
			guards: [{ formula: eq(x, int(3)) }],
			goal: gt(x, int(1)),
		});
	});

	it("keeps predicate parameters available for abstraction", () => {
		const assumptions = [{ kappa: 1, param: witness("y").binder, createdAt: 0 }];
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
		const bindings = scope.bindings.concat(witness("a"));
		const guards = [{ formula }];
		const goal = gt(y, int(5));
		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({ guards, goal });
	});

	it.each([
		{ name: "duplicate names", bindings: [witness("y"), witness("y")], goal: gt(y, int(0)) },
		{ name: "a nested quantifier", bindings: [witness("y")], goal: Build.exists([outer.binder], gt(y, x)) },
		{
			name: "a row",
			bindings: [witness("y")],
			goal: eq(Build.row(Build.rowExtend("key", y, Build.rowEmpty), Build.Row), Build.row(Build.rowEmpty, Build.Row)),
		},
	])("keeps the defining guard intact for $name", ({ bindings, goal }) => {
		const guards = [{ formula: eq(y, int(5)) }];
		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({ guards, goal });
	});

	it("confines ground reductions to the implication that binds the witness", () => {
		const bindings = [witness("x"), witness("y")];
		const guards = [{ formula: eq(x, int(5)) }, { formula: eq(y, add(x, int(1))) }];
		const goal = eq(Build.hole(7, mul(y, int(2))), Build.bool(true));
		expect(simplify({ bindings, assumptions: [], guards, goal })).toEqual({
			guards: [],
			goal: eq(Build.hole(7, int(12)), Build.bool(true)),
		});
		expect(simplify({ bindings, assumptions: [], guards: [], goal })).toEqual({ guards: [], goal });
	});
});
