import assert from "node:assert";
import { defaultContext } from "@yap/shared/lib/constants";
import * as Metas from "@yap/elaboration/shared/metas";
import * as Eff from "@yap/utils/effects";
import { run, VC } from "../V2/effects";
import { describe, expect, it } from "vitest";
import { Build, DSL } from "../solver/ivl";
import { context, hole, local, simplify, witness } from "./constraints";

const { a, b, x, y, add, mul, int, eq, gt, lt, and } = DSL;

describe("One-point simplification", () => {
	it("uses an equality on the result to simplify the argument's guard and goal", () => {
		const argument = witness("x", lt(x, int(8)));
		const scope = context(argument, witness("r", eq(x, int(5))));
		expect(simplify({ context: scope, goal: gt(x, int(0)) })).toEqual({
			guards: [{ owner: argument.binding, formula: DSL.T }],
			goal: DSL.T,
		});
	});

	it("preserves decimal equality when a real witness becomes concrete", () => {
		const real = (value: string) => Build.num(value, Build.Real);
		const v = Build.var_("v", Build.Real);
		const scope = context(witness("v", eq(v, real("0.2")), Build.Real));
		const goal = eq(Build.arith("+", v, real("0.1"), Build.Real), real("0.3"), "decimal");
		expect(simplify({ context: scope, goal })).toEqual({ guards: [], goal: Build.true_("decimal") });
	});

	it("interprets dependent witnesses in binder order under an open predicate", () => {
		const premise = and(eq(mul(a, int(2)), b), eq(a, add(x, int(1))));
		const scope = context(local("x", 0), witness("a"), witness("b", premise));
		const goal = eq(Build.hole(7, b), Build.bool(true), "call");
		expect(simplify({ context: scope, goal })).toEqual({
			guards: [],
			goal: eq(Build.hole(7, mul(add(x, int(1)), int(2))), Build.bool(true), "call"),
		});
	});

	it("substitutes an open predicate into the remaining premise and goal", () => {
		const flag = Build.var_("flag", Build.Bool);
		const predicate = Build.hole(2, x);
		const result = witness("flag", and(DSL.not(hole(3, flag)), eq(predicate, flag)), Build.Bool);
		const scope = context(local("x", 0), result);
		expect(simplify({ context: scope, goal: hole(4, flag) })).toEqual({
			guards: [{ owner: result.binding, formula: DSL.not(hole(3, predicate)) }],
			goal: hole(4, predicate),
		});
	});

	it.each(["flag", "later"])("preserves a definition when the predicate argument refers to %s", name => {
		const flag = Build.var_("flag", Build.Bool);
		const formula = eq(flag, Build.hole(2, Build.var_(name, Build.Bool)));
		const later = witness("later", formula, Build.Bool);
		const scope = context(witness("flag", undefined, Build.Bool), later);
		const goal = eq(flag, Build.bool(true));
		expect(simplify({ context: scope, goal })).toEqual({ guards: [{ owner: later.binding, formula }], goal });
	});

	it("simplifies earlier guards and retains the second equality and its scope", () => {
		const argument = witness("y", gt(y, int(0), "positive"));
		const result = witness("r", and(eq(y, x), eq(y, int(1), "branch")));
		const scope = context(local("x", 0), argument, result);
		expect(simplify({ context: scope, goal: gt(y, int(5), "goal") })).toEqual({
			guards: [
				{ owner: argument.binding, formula: gt(x, int(0), "positive") },
				{ owner: result.binding, formula: eq(x, int(1), "branch") },
			],
			goal: gt(x, int(5), "goal"),
		});
	});

	it("eliminates the witness and preserves the local's equality", () => {
		const outer = local("x", 0, eq(x, int(3)));
		const scope = context(outer, witness("y", eq(x, y)));
		expect(simplify({ context: scope, goal: gt(y, int(1)) })).toEqual({
			guards: [{ owner: outer.binding, formula: eq(x, int(3)) }],
			goal: gt(x, int(1)),
		});
	});

	it("consumes only the first occurrence of a shared equality", () => {
		const equality = eq(x, int(5), "shared");
		const result = witness("r", equality);
		const scope = context(witness("x", equality), result);
		expect(simplify({ context: scope, goal: gt(x, int(0)) })).toEqual({
			guards: [{ owner: result.binding, formula: Build.true_("shared") }],
			goal: DSL.T,
		});
	});

	it("keeps predicate parameters available for abstraction", () => {
		const parameter = witness("y", and(hole(1, y), eq(y, x)));
		const scope = context(local("x", 0), parameter);
		const goal = gt(y, int(0));
		expect(simplify({ context: scope, goal })).toEqual({ guards: [{ owner: parameter.binding, formula: eq(y, x) }], goal });
	});

	it.each([
		{ name: "self-reference", formula: eq(y, add(y, int(1))) },
		{ name: "a later binder", formula: eq(y, add(a, int(1))) },
		{ name: "a sort mismatch", formula: eq(y, Build.str("config")) },
		{ name: "a negated equality", formula: Build.not(eq(y, x)) },
	])("preserves a guard containing $name", ({ formula }) => {
		const result = witness("a", formula);
		const scope = context(local("x", 0), witness("y"), result);
		const goal = gt(y, int(5));
		expect(simplify({ context: scope, goal })).toEqual({ guards: [{ owner: result.binding, formula }], goal });
	});

	it.each([
		{ name: "duplicate names", outer: witness("y"), goal: gt(y, int(0)), expected: { context: { issue: "Duplicate binder" } } },
		{
			name: "a nested quantifier",
			outer: witness("a"),
			goal: Build.exists([{ name: "x", sort: Build.Int }], gt(y, x)),
			expected: { goal: { tag: "Unsupported" } },
		},
		{
			name: "a row",
			outer: witness("a"),
			goal: eq(Build.row(Build.rowExtend("key", y, Build.rowEmpty), Build.Row), Build.row(Build.rowEmpty, Build.Row)),
			expected: { goal: { tag: "Unsupported" } },
		},
	])("keeps the defining guard intact for $name", ({ outer, goal, expected }) => {
		const result = witness("y", eq(y, int(5)));
		const { answer } = run(defaultContext, Metas.empty, () => VC.bind([outer, result], VC.require(goal)));
		assert(!Eff.failed(answer));
		const body = DSL.forall([result.binding.binder], DSL.implies(eq(y, int(5)), goal));
		expect(answer.vc).toEqual(DSL.forall([outer.binding.binder], body));
		expect(answer.constraints).toMatchObject([expected]);
	});

	it("confines ground reductions to the implication that binds the witness", () => {
		const scope = context(witness("x", eq(x, int(5))), witness("y", eq(y, add(x, int(1)))));
		const goal = hole(7, mul(y, int(2)));
		expect(simplify({ context: scope, goal })).toEqual({ guards: [], goal: hole(7, int(12)) });
		expect(simplify({ context: context(witness("x"), witness("y")), goal })).toEqual({ guards: [], goal });
	});
});
