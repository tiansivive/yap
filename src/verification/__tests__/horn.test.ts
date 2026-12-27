import { describe, expect, it } from "vitest";
import { Build, DSL, type IVL } from "../solver/ivl";
import { Validity } from "../validity";
import { solve } from "./constraints";

const { and, eq, gt, int, lt, x, y } = DSL;
const binder = (name: string): IVL.Binder => ({ name, sort: Build.Int });
const assume = (kappa: IVL.Kappa, name: string) => ({ kappa, param: binder(name) });
const hole = (id: IVL.Kappa, arg: IVL.Term) => eq(Build.hole(id, arg), Build.bool(true));

describe("Solving emitted Horn constraints", () => {
	it.each([{ guards: [{ formula: gt(y, int(0)) }, { formula: eq(y, x) }] }, { guards: [{ formula: eq(x, y) }, { formula: gt(y, int(0)) }] }])(
		"uses the same witness definition in the guard and goal ($#)",
		({ guards }) => {
			const scope = { binders: [binder("x"), binder("y")], assumptions: [assume(1, "x")], guards };
			const assignment = solve([{ ...scope, goal: gt(y, int(5)) }]);

			expect(assignment.get(1)?.body).toEqual(DSL.implies(gt(x, int(0)), gt(x, int(5))));
			expect(Validity.check(hole(1, int(-1)), assignment).tag).toBe("valid");
			expect(Validity.check(hole(1, int(2)), assignment).tag).toBe("invalid");
			expect(Validity.check(hole(1, int(6)), assignment).tag).toBe("valid");
		},
	);

	it("discharges an assumed predicate through a witness at a deeper level", () => {
		const guards = [{ formula: eq(y, Build.var_("x", Build.Int, 2)) }];
		const scope = { binders: [binder("x"), binder("y")], assumptions: [assume(1, "x")], guards };
		expect(solve([{ ...scope, goal: hole(1, y) }]).get(1)?.body).toEqual(DSL.T);
	});

	it("keeps an open predicate in a Boolean guard outside direct inference", () => {
		const binders = [binder("x"), { name: "flag", sort: Build.Bool }];
		const guards = [{ formula: eq(Build.var_("flag", Build.Bool), Build.hole(2, x)) }];
		const scope = { binders, assumptions: [assume(1, "x")], guards };
		expect(solve([{ ...scope, goal: gt(x, int(0)) }]).size).toBe(0);
	});

	it("accumulates conjuncts and guards under one formal parameter", () => {
		const scope = { binders: [binder("x")], assumptions: [assume(1, "x")], guards: [] };
		const guarded = { binders: [binder("y")], assumptions: [assume(1, "y")], guards: [{ formula: gt(y, int(2)) }] };
		const assignment = solve([
			{ ...scope, goal: gt(x, int(0)) },
			{ ...scope, goal: lt(x, int(10)) },
			{ ...guarded, goal: lt(y, int(5)) },
		]);
		expect(assignment.get(1)).toEqual({
			param: { name: "x", sort: Build.Int },
			body: and(gt(x, int(0)), lt(x, int(10)), DSL.implies(gt(x, int(2)), lt(x, int(5)))),
		});
		expect(Validity.check(hole(1, int(1)), assignment).tag).toBe("valid");
		expect(Validity.check(hole(1, int(6)), assignment).tag).toBe("invalid");
	});

	it("discharges a reflexive equality on an ambient variable while inferring a local predicate", () => {
		const scope = { binders: [binder("x")], assumptions: [assume(1, "x")], guards: [] };
		const assignment = solve([
			{ ...scope, goal: gt(x, int(0)) },
			{ ...scope, goal: eq(y, y) },
		]);
		expect(assignment.get(1)?.body).toEqual(gt(x, int(0)));
	});

	it("selects the innermost eligible assumption and projects a fresh alias", () => {
		const scope = { binders: [binder("x"), binder("y")], assumptions: [assume(1, "x"), assume(2, "x"), assume(3, "y")], guards: [{ formula: eq(y, x) }] };
		const assignment = solve([{ ...scope, goal: gt(x, int(0), "argument") }]);
		expect(assignment.get(2)?.body).toEqual(gt(x, int(0), "argument"));
		expect(assignment.get(1)?.body).toEqual(DSL.T);
		expect(assignment.get(3)?.body).toEqual(DSL.T);
	});

	it("keeps dependent premises and independent callback goals open", () => {
		const binders = [binder("x")];
		const assignment = solve([
			{ binders, assumptions: [assume(1, "x")], guards: [], goal: hole(2, x) },
			{ binders, assumptions: [assume(2, "x")], guards: [], goal: gt(x, int(0)) },
			{ binders: [], assumptions: [], guards: [], goal: hole(3, int(1)) },
		]);
		expect([...assignment.keys()]).toEqual([2]);
		expect(assignment.get(2)?.body).toEqual(gt(x, int(0)));
		expect(Validity.check(hole(3, int(1)), assignment).tag).toBe("unknown");
	});

	it("recognizes reflexive goals and guards from different source locations", () => {
		const scope = { binders: [binder("x")], assumptions: [assume(1, "x")], guards: [{ formula: DSL.not(gt(x, int(0), "premise comparison"), "premise") }] };
		const concrete = DSL.lt(x, int(10));
		const assignment = solve([
			{ ...scope, guards: [], goal: concrete },
			{ ...scope, goal: hole(1, x) },
			{ ...scope, goal: DSL.not(gt(x, int(0), "goal comparison"), "goal") },
			{ binders: [], assumptions: [], guards: [], goal: hole(1, int(1)) },
		]);
		expect(assignment.get(1)?.body).toEqual(concrete);
	});

	it.each([
		{ binders: [binder("x")], assumptions: [], guards: [{ formula: hole(1, int(0)) }], goal: gt(x, int(0)) },
		{ binders: [binder("x"), binder("x")], assumptions: [assume(1, "x")], guards: [], goal: gt(x, int(0)) },
		{ binders: [binder("x"), binder("y")], assumptions: [assume(1, "x")], guards: [{ formula: gt(y, int(0)) }], goal: lt(x, int(1)) },
		{ binders: [binder("x")], assumptions: [assume(1, "x")], guards: [], goal: Build.exists([{ name: "y", sort: Build.Int }], gt(y, x)) },
		{ binders: [binder("x")], assumptions: [assume(1, "x")], guards: [], goal: DSL.not(hole(1, int(0))) },
	])("leaves a requirement outside the direct fragment open: $goal.tag", constraint => {
		expect(solve([constraint]).size).toBe(0);
	});
});
