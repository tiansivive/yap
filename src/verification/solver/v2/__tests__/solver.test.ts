import { describe, expect, it } from "vitest";
import { Build } from "../../ivl/build";
import * as DSL from "../../ivl/dsl";
import { Solver } from "../solver";

const fx = Build.app("f", [DSL.x], Build.Int);
const fa = Build.app("f", [Build.const_("a", Build.Int)], Build.Int);

describe("v2 solver API", () => {
	describe("linear real arithmetic", () => {
		const [x, y, a, r] = ["x", "y", "a", "r"].map(name => Build.var_(name, Build.Real));
		const n = (value: number) => Build.num(value, Build.Real);
		const plus = (l: typeof x, rt: typeof x) => Build.arith("+", l, rt, Build.Real);
		const minus = (l: typeof x, rt: typeof x) => Build.arith("-", l, rt, Build.Real);

		it.each([
			{ name: "x - y >= 1, x + y >= 3", formula: DSL.and(DSL.gte(minus(x, y), n(1)), DSL.gte(plus(x, y), n(3))), expected: "sat" },
			{ name: "x - y >= 1, x + y <= 0, y >= 0", formula: DSL.and(DSL.gte(minus(x, y), n(1)), DSL.lte(plus(x, y), n(0)), DSL.gte(y, n(0))), expected: "unsat" },
			{ name: "r >= 5, a <= 0, r = a", formula: DSL.and(DSL.gte(r, n(5)), DSL.lte(a, n(0)), DSL.eq(r, a)), expected: "unsat" },
			{ name: "a > 0, r = a, r <= 0", formula: DSL.and(DSL.gt(a, n(0)), DSL.eq(r, a), DSL.lte(r, n(0))), expected: "unsat" },
			{ name: "a > 0, r = a, r < 1", formula: DSL.and(DSL.gt(a, n(0)), DSL.eq(r, a), DSL.lt(r, n(1))), expected: "sat" },
			{ name: "x > 0, x <= 0", formula: DSL.and(DSL.gt(x, n(0)), DSL.lte(x, n(0))), expected: "unsat" },
			{ name: "x >= 0, x > 0, x <= 0", formula: DSL.and(DSL.gte(x, n(0)), DSL.gt(x, n(0)), DSL.lte(x, n(0))), expected: "unsat" },
			{ name: "x - y > 0, y - x > 0", formula: DSL.and(DSL.gt(minus(x, y), n(0)), DSL.gt(minus(y, x), n(0))), expected: "unsat" },
			{ name: "not (r < a), a >= 1, r <= 0", formula: DSL.and(DSL.not(DSL.lt(r, a)), DSL.gte(a, n(1)), DSL.lte(r, n(0))), expected: "unsat" },
			{
				name: "not (x - y != 0), x >= 1, y <= 0",
				formula: DSL.and(DSL.not(DSL.neq(minus(x, y), n(0))), DSL.gte(x, n(1)), DSL.lte(y, n(0))),
				expected: "unsat",
			},
			{ name: "x = 1, not (x > 0)", formula: DSL.and(DSL.eq(x, n(1)), DSL.not(DSL.gt(x, n(0)))), expected: "unsat" },
			{ name: "x = 1, not (x <= 1)", formula: DSL.and(DSL.eq(x, n(1)), DSL.not(DSL.lte(x, n(1)))), expected: "unsat" },
			{ name: "x = 5, x + 1 != 6", formula: DSL.and(DSL.eq(x, n(5)), DSL.neq(plus(x, n(1)), n(6))), expected: "unsat" },
			{ name: "x = 5, not (x + 1 = 6)", formula: DSL.and(DSL.eq(x, n(5)), DSL.not(DSL.eq(plus(x, n(1)), n(6)))), expected: "unsat" },
			{ name: "x = 2, y = 3, x + y != 5", formula: DSL.and(DSL.eq(x, n(2)), DSL.eq(y, n(3)), DSL.neq(plus(x, y), n(5))), expected: "unsat" },
			{ name: "x <= 0, x != 0", formula: DSL.and(DSL.lte(x, n(0)), DSL.neq(x, n(0))), expected: "sat" },
			{
				name: "x = f(1), x != f(2)",
				formula: DSL.and(DSL.eq(x, Build.app("f", [n(1)], Build.Real)), DSL.neq(x, Build.app("f", [n(2)], Build.Real))),
				expected: "sat",
			},
		] as const)("returns $expected for $name", ({ formula, expected }) => {
			expect(Solver.check(formula).tag).toBe(expected);
		});

		it("combines arithmetic with equality of the callees", () => {
			const result = Build.uninterpreted("T");
			const sort = Build.fn([Build.Real], result);
			const f = Build.var_("f", sort);
			const g = Build.var_("g", sort);
			const different = DSL.neq(Build.app(f, [plus(x, n(1))], result), Build.app(g, [n(6)], result));
			const fixed = DSL.eq(x, n(5));
			expect(Solver.check(DSL.and(fixed, DSL.eq(f, g), different)).tag).toBe("unsat");
			expect(Solver.check(DSL.and(fixed, DSL.or(DSL.eq(f, g), DSL.neq(f, g)), different)).tag).toBe("sat");
		});

		it("uses congruent numeric results in arithmetic", () => {
			const f = (t: typeof x) => Build.app("f", [t], Build.Real);
			const less = DSL.lt(plus(f(x), n(1)), plus(f(y), n(1)));
			expect(Solver.check(DSL.and(DSL.eq(x, y), less)).tag).toBe("unsat");
		});

		it("keeps shared numeric variables distinct from string literals", () => {
			const f = (t: typeof x) => Build.app("f", [t], Build.Bool);
			const equal = DSL.and(DSL.lte(x, y), DSL.lte(y, x));
			expect(Solver.check(DSL.and(equal, DSL.neq(f(x), f(y)))).tag).toBe("unsat");
			expect(Solver.check(DSL.and(equal, DSL.eq(f(x), f(y)), DSL.neq(Build.str("x"), Build.str("y")))).tag).toBe("sat");
		});

		it("splits only when the candidate hits the excluded value", () => {
			const different = DSL.neq(x, n(0));
			const strict = Solver.run(DSL.and(DSL.gt(x, n(0)), different));
			const closed = Solver.run(DSL.and(DSL.gte(x, n(0)), different));
			expect(strict.clauses.filter(c => c.origin === "arith:disequality")).toHaveLength(0);
			expect(closed.clauses.filter(c => c.origin === "arith:disequality")).toHaveLength(1);
			expect(closed.result.tag).toBe("sat");
		});

		it("allows equality after backtracking over a disequality split", () => {
			const fixed = DSL.eq(x, n(5));
			const check = Solver.run(DSL.and(fixed, DSL.or(DSL.neq(plus(x, n(1)), n(6)), fixed)));
			expect(check.steps.some(step => step.tag === "backjump")).toBe(true);
			expect(check.result.tag).toBe("sat");
		});
	});

	describe("Boolean values", () => {
		const v = Build.const_("v", Build.Bool);
		const w = Build.const_("w", Build.Bool);
		const truth = (term: typeof v) => DSL.eq(term, Build.bool(true));

		it.each([
			{ name: "true = false", formula: DSL.eq(Build.bool(true), Build.bool(false)), expected: "unsat" },
			{ name: "true != false", formula: DSL.neq(Build.bool(true), Build.bool(false)), expected: "sat" },
			{ name: "v = true and v = false", formula: DSL.and(truth(v), DSL.eq(v, Build.bool(false))), expected: "unsat" },
			{ name: "v = false", formula: DSL.eq(v, Build.bool(false)), expected: "sat" },
			{ name: "Boolean application named true", formula: DSL.neq(v, Build.app("true", [DSL.int(0)], Build.Bool)), expected: "sat" },
			{ name: "false equality transitivity", formula: DSL.and(DSL.eq(v, Build.bool(false)), DSL.eq(w, Build.bool(false)), DSL.neq(v, w)), expected: "unsat" },
			{
				name: "false congruence",
				formula: DSL.and(DSL.eq(v, Build.bool(false)), DSL.neq(Build.app("f", [v], Build.Int), Build.app("f", [Build.bool(false)], Build.Int))),
				expected: "unsat",
			},
			{
				name: "congruence under negation",
				formula: DSL.and(DSL.not(truth(v)), DSL.neq(Build.app("f", [v], Build.Int), Build.app("f", [Build.bool(false)], Build.Int))),
				expected: "unsat",
			},
			{ name: "transitive Boolean contradiction", formula: DSL.and(DSL.eq(v, w), truth(v), DSL.eq(w, Build.bool(false))), expected: "unsat" },
			{
				name: "v = (a > 0), v, a <= 0",
				formula: DSL.and(DSL.eq(v, Build.prop(DSL.gt(DSL.a, DSL.int(0)))), truth(v), DSL.lte(DSL.a, DSL.int(0))),
				expected: "unsat",
			},
			{
				name: "two independent comparison values",
				formula: DSL.and(DSL.eq(v, Build.prop(DSL.gt(DSL.a, DSL.int(0)))), DSL.eq(w, Build.prop(DSL.gt(DSL.b, DSL.int(5)))), truth(v), DSL.not(truth(w))),
				expected: "sat",
			},
			{
				name: "nested comparison arguments",
				formula: DSL.and(
					DSL.eq(Build.app("f", [Build.prop(DSL.eq(DSL.a, DSL.int(0)))], Build.Int), DSL.int(1)),
					DSL.eq(DSL.a, DSL.int(0)),
					DSL.neq(Build.app("f", [Build.bool(true)], Build.Int), DSL.int(1)),
				),
				expected: "unsat",
			},
			{
				name: "two comparison values in one atom",
				formula: DSL.and(
					DSL.eq(Build.prop(DSL.eq(DSL.a, DSL.int(0))), Build.prop(DSL.eq(DSL.b, DSL.int(0)))),
					DSL.eq(DSL.a, DSL.int(0)),
					DSL.neq(DSL.b, DSL.int(0)),
				),
				expected: "unsat",
			},
		] as const)("returns $expected for $name", ({ formula, expected }) => {
			expect(Solver.check(formula).tag).toBe(expected);
		});
	});

	it.each([
		{ name: "true", formula: DSL.T, expected: "sat" },
		{ name: "false", formula: DSL.F, expected: "unsat" },
		{ name: "propositional contradiction", formula: DSL.and(DSL.eq(DSL.x, DSL.int(1)), DSL.not(DSL.eq(DSL.x, DSL.int(1)))), expected: "unsat" },
		{
			name: "arithmetic contradiction",
			formula: DSL.and(DSL.lte(DSL.add(DSL.x, DSL.y), DSL.int(5)), DSL.gte(DSL.x, DSL.int(3)), DSL.gte(DSL.y, DSL.int(3))),
			expected: "unsat",
		},
		{
			name: "quantifier contradiction",
			formula: DSL.and(DSL.eq(fa, DSL.int(1)), DSL.forall([{ name: "x", sort: Build.Int }], DSL.neq(fx, DSL.int(1)), "forall_f_neq_1", [{ terms: [fx] }])),
			expected: "unsat",
		},
	] as const)("returns $expected for $name", ({ formula, expected }) => {
		expect(Solver.check(formula).tag).toBe(expected);
	});

	it("instantiates integer binders when the only literal is real", () => {
		const binders = [
			{ name: "n", sort: Build.Int },
			{ name: "r", sort: Build.Real },
		];
		const n = Build.var_("n", Build.Int);
		const r = Build.var_("r", Build.Real);
		const body = DSL.implies(DSL.eq(r, Build.num("0.5", Build.Real)), DSL.neq(n, n));

		expect(Solver.check(DSL.forall(binders, body)).tag).toBe("unsat");
	});

	it("detects an EUF congruence contradiction v1 misses", () => {
		const f_x = Build.app("f", [DSL.x], Build.Int);
		const f_y = Build.app("f", [DSL.y], Build.Int);

		expect(Solver.check(DSL.and(DSL.eq(DSL.x, DSL.y), DSL.neq(f_x, f_y))).tag).toBe("unsat");
	});

	it("uses callee equality to prove application equality", () => {
		const sort = Build.fn([Build.Int], Build.Int);
		const f = Build.var_("f", sort);
		const g = Build.var_("g", sort);
		const different = DSL.neq(Build.app(f, [DSL.x], Build.Int), Build.app(g, [DSL.x], Build.Int));
		expect(Solver.check(different).tag).toBe("sat");
		expect(Solver.check(DSL.and(DSL.eq(f, g), different)).tag).toBe("unsat");
	});

	it("collects quantifier round trace events", () => {
		const check = Solver.run(
			DSL.and(DSL.eq(fa, DSL.int(1), "f_a_is_1"), DSL.forall([{ name: "x", sort: Build.Int }], DSL.neq(fx, DSL.int(1)), "forall_f_neq_1", [{ terms: [fx] }])),
		);

		expect(check.result.tag).toBe("unsat");
		expect(check.steps.some(step => step.tag === "round")).toBe(true);
	});
});
