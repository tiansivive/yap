import { describe, expect, it } from "vitest";
import { Build, DSL, type IVL } from "../solver/ivl";
import { Validity } from "../validity";
import { solve, witness } from "./constraints";

const { and, eq, gt, int, lt, x, y } = DSL;
const assume = (kappa: IVL.Kappa, name: string) => ({ kappa, param: { name, sort: Build.Int }, createdAt: 0 });
const hole = (id: IVL.Kappa, arg: IVL.Term) => eq(Build.hole(id, arg), Build.bool(true));

describe("Solving emitted Horn constraints", () => {
	it.each([{ guards: [{ formula: gt(y, int(0)) }, { formula: eq(y, x) }] }, { guards: [{ formula: eq(x, y) }, { formula: gt(y, int(0)) }] }])(
		"uses the same witness definition in the guard and goal ($#)",
		({ guards }) => {
			const scope = { bindings: [witness("x"), witness("y")], assumptions: [assume(1, "x")], guards };
			const assignment = solve([{ ...scope, goal: gt(y, int(5)) }]);

			expect(assignment.get(1)?.body).toEqual(DSL.implies(gt(x, int(0)), gt(x, int(5))));
			expect(Validity.check(hole(1, int(-1)), assignment).tag).toBe("valid");
			expect(Validity.check(hole(1, int(2)), assignment).tag).toBe("invalid");
			expect(Validity.check(hole(1, int(6)), assignment).tag).toBe("valid");
		},
	);

	it("scopes a witness definition to its clause when the next clause reuses its name", () => {
		const assignment = solve([
			{ bindings: [witness("x"), witness("y")], assumptions: [assume(1, "x")], guards: [{ formula: eq(y, x) }], goal: gt(y, int(0)) },
			{ bindings: [witness("y")], assumptions: [assume(2, "y")], guards: [], goal: lt(y, int(5)) },
		]);

		expect(assignment.get(1)?.body).toEqual(gt(x, int(0)));
		expect(assignment.get(2)?.body).toEqual(lt(y, int(5)));
	});

	it("discharges an assumed predicate through a witness equality", () => {
		const guards = [{ formula: eq(y, x) }];
		const scope = { bindings: [witness("x"), witness("y")], assumptions: [assume(1, "x")], guards };
		expect(solve([{ ...scope, goal: hole(1, y) }]).get(1)?.body).toEqual(DSL.T);
	});

	it("excludes a match witness from a predicate's captured locals", () => {
		const local = { tag: "Local", binder: { name: "n", sort: Build.Int }, level: 0 } as const;
		const bindings = [local, witness("y"), witness("x")];
		const assumptions = [{ ...assume(1, "x"), createdAt: 1 }];
		const scope = { bindings, assumptions, guards: [] };
		const goal = lt(x, Build.var_("n", Build.Int));
		expect(solve([{ ...scope, goal }]).get(1)).toEqual({ param: { name: "x", sort: Build.Int }, body: goal, captures: new Map([["n", 0]]) });
		expect(solve([{ ...scope, goal: lt(x, y) }]).size).toBe(0);
	});

	it("captures a branch condition and leaves the outer contract with its caller", () => {
		const n = Build.var_("n", Build.Int);
		const outer = { tag: "Local", binder: { name: "n", sort: Build.Int }, level: 0 } as const;
		const later = { tag: "Local", binder: { name: "y", sort: Build.Int }, level: 1 } as const;
		const bindings = [outer, later, witness("x")];
		const assumptions = [{ ...assume(1, "x"), createdAt: 1 }];
		const branch = lt(n, int(5));
		const guards = [{ formula: gt(n, int(0)), declaredBy: outer.binder }, { formula: branch }];
		const goal = gt(x, int(0));
		const inferred = solve([{ bindings, assumptions, guards, goal }]).get(1);
		expect(inferred?.body).toEqual(DSL.implies(branch, goal));
		expect(inferred?.captures).toEqual(new Map([["n", 0]]));
		expect(solve([{ bindings, assumptions, guards, goal: lt(x, y) }]).size).toBe(0);
	});

	it("infers the independent requirement when the Boolean witness is unused", () => {
		const bindings = [witness("x"), witness("flag", Build.Bool)];
		const definition = eq(Build.var_("flag", Build.Bool), Build.hole(2, x));
		const goal = gt(x, int(0));
		const assignment = solve([{ bindings, assumptions: [assume(1, "x")], guards: [{ formula: definition }], goal }]);

		expect(assignment.get(1)?.body).toEqual(goal);
		expect(assignment.has(2)).toBe(false);
		const vc = Build.forall(
			bindings.map(b => b.binder),
			DSL.implies(and(hole(1, x), definition), goal),
		);
		expect(Validity.check(vc, assignment).tag).toBe("unknown");
	});

	it("keeps the requirement open when a remaining premise depends on the predicate", () => {
		const bindings = [witness("x"), witness("flag", Build.Bool)];
		const flag = Build.var_("flag", Build.Bool);
		const guards = [{ formula: eq(flag, Build.hole(2, x)) }, { formula: eq(flag, Build.bool(true)) }];
		expect(solve([{ bindings, assumptions: [assume(1, "x")], guards, goal: gt(x, int(0)) }]).size).toBe(0);
	});

	it("accumulates conjuncts and guards under one formal parameter", () => {
		const scope = { bindings: [witness("x")], assumptions: [assume(1, "x")], guards: [] };
		const guarded = { bindings: [witness("y")], assumptions: [assume(1, "y")], guards: [{ formula: gt(y, int(2)) }] };
		const assignment = solve([
			{ ...scope, goal: gt(x, int(0)) },
			{ ...scope, goal: lt(x, int(10)) },
			{ ...guarded, goal: lt(y, int(5)) },
		]);
		expect(assignment.get(1)).toEqual({
			param: { name: "x", sort: Build.Int },
			captures: new Map(),
			body: and(gt(x, int(0)), lt(x, int(10)), DSL.implies(gt(x, int(2)), lt(x, int(5)))),
		});
		expect(Validity.check(hole(1, int(1)), assignment).tag).toBe("valid");
		expect(Validity.check(hole(1, int(6)), assignment).tag).toBe("invalid");
	});

	it("discharges a reflexive equality on an ambient variable while inferring a local predicate", () => {
		const scope = { bindings: [witness("x")], assumptions: [assume(1, "x")], guards: [] };
		const assignment = solve([
			{ ...scope, goal: gt(x, int(0)) },
			{ ...scope, goal: eq(y, y) },
		]);
		expect(assignment.get(1)?.body).toEqual(gt(x, int(0)));
	});

	it("selects the innermost eligible assumption and projects a fresh alias", () => {
		const scope = { bindings: [witness("x"), witness("y")], assumptions: [assume(1, "x"), assume(2, "x"), assume(3, "y")], guards: [{ formula: eq(y, x) }] };
		const assignment = solve([{ ...scope, goal: gt(x, int(0), "argument") }]);
		expect(assignment.get(2)?.body).toEqual(gt(x, int(0), "argument"));
		expect(assignment.get(1)?.body).toEqual(DSL.T);
		expect(assignment.get(3)?.body).toEqual(DSL.T);
	});

	it("keeps dependent premises and independent callback goals open", () => {
		const bindings = [witness("x")];
		const assignment = solve([
			{ bindings, assumptions: [assume(1, "x")], guards: [], goal: hole(2, x) },
			{ bindings, assumptions: [assume(2, "x")], guards: [], goal: gt(x, int(0)) },
			{ bindings: [], assumptions: [], guards: [], goal: hole(3, int(1)) },
		]);
		expect([...assignment.keys()]).toEqual([2]);
		expect(assignment.get(2)?.body).toEqual(gt(x, int(0)));
		expect(Validity.check(hole(3, int(1)), assignment).tag).toBe("unknown");
	});

	it("recognizes reflexive goals and guards from different source locations", () => {
		const scope = { bindings: [witness("x")], assumptions: [assume(1, "x")], guards: [{ formula: DSL.not(gt(x, int(0), "premise comparison"), "premise") }] };
		const concrete = DSL.lt(x, int(10));
		const assignment = solve([
			{ ...scope, guards: [], goal: concrete },
			{ ...scope, goal: hole(1, x) },
			{ ...scope, goal: DSL.not(gt(x, int(0), "goal comparison"), "goal") },
			{ bindings: [], assumptions: [], guards: [], goal: hole(1, int(1)) },
		]);
		expect(assignment.get(1)?.body).toEqual(concrete);
	});

	it.each([
		{ bindings: [witness("x")], assumptions: [], guards: [{ formula: hole(1, int(0)) }], goal: gt(x, int(0)) },
		{ bindings: [witness("x"), witness("x")], assumptions: [assume(1, "x")], guards: [], goal: gt(x, int(0)) },
		{ bindings: [witness("x"), witness("y")], assumptions: [assume(1, "x")], guards: [{ formula: gt(y, int(0)) }], goal: lt(x, int(1)) },
		{ bindings: [witness("x")], assumptions: [assume(1, "x")], guards: [], goal: Build.exists([{ name: "y", sort: Build.Int }], gt(y, x)) },
		{ bindings: [witness("x")], assumptions: [assume(1, "x")], guards: [], goal: DSL.not(hole(1, int(0))) },
	])("leaves a requirement outside the direct fragment open: $goal.tag", constraint => {
		expect(solve([constraint]).size).toBe(0);
	});
});
