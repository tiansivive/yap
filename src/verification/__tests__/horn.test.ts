import { describe, expect, it } from "vitest";
import { Build, DSL } from "../solver/ivl";
import { Validity } from "../validity";
import { context, contextAt, hole, local, solve, witness } from "./constraints";

const { and, eq, gt, int, lt, x, y } = DSL;

describe("Solving emitted Horn constraints", () => {
	it.each([and(gt(y, int(0)), eq(y, x)), and(eq(x, y), gt(y, int(0)))])("uses the same witness definition in the guard and goal ($#)", premise => {
		const scope = context(witness("x", hole(1, x)), witness("y", premise));
		const assignment = solve([{ context: scope, goal: gt(y, int(5)) }]);

		expect(assignment.get(1)?.body).toEqual(DSL.implies(gt(x, int(0)), gt(x, int(5))));
		expect(Validity.check(hole(1, int(-1)), assignment).tag).toBe("valid");
		expect(Validity.check(hole(1, int(2)), assignment).tag).toBe("invalid");
		expect(Validity.check(hole(1, int(6)), assignment).tag).toBe("valid");
	});

	it("scopes a witness definition to its clause when the next clause reuses its name", () => {
		const assignment = solve([
			{ context: context(witness("x", hole(1, x)), witness("y", eq(y, x))), goal: gt(y, int(0)) },
			{ context: context(witness("y", hole(2, y))), goal: lt(y, int(5)) },
		]);

		expect(assignment.get(1)?.body).toEqual(gt(x, int(0)));
		expect(assignment.get(2)?.body).toEqual(lt(y, int(5)));
	});

	it("discharges an assumed predicate through a witness equality", () => {
		const scope = context(witness("x", hole(1, x)), witness("y", eq(y, x)));
		expect(solve([{ context: scope, goal: hole(1, y) }]).get(1)?.body).toEqual(DSL.T);
	});

	it("captures a local at its lexical level when a match witness precedes it", () => {
		const scope = contextAt(1, witness("y"), local("n", 0), witness("x", hole(1, x)));
		const goal = lt(x, Build.var_("n", Build.Int));
		expect(solve([{ context: scope, goal }]).get(1)).toEqual({ param: { name: "x", sort: Build.Int }, body: goal, captures: new Map([["n", 0]]) });
		expect(solve([{ context: scope, goal: lt(x, y) }]).size).toBe(0);
	});

	it("captures a branch condition and leaves the outer contract with its caller", () => {
		const n = Build.var_("n", Build.Int);
		const branch = lt(n, int(5));
		const scope = contextAt(1, local("n", 0, gt(n, int(0))), local("y", 1), witness("x", and(hole(1, x), branch)));
		const goal = gt(x, int(0));
		const inferred = solve([{ context: scope, goal }]).get(1);
		expect(inferred?.body).toEqual(DSL.implies(branch, goal));
		expect(inferred?.captures).toEqual(new Map([["n", 0]]));
		expect(solve([{ context: scope, goal: lt(x, y) }]).size).toBe(0);
	});

	it("infers the independent requirement when the Boolean witness is unused", () => {
		const definition = eq(Build.var_("flag", Build.Bool), Build.hole(2, x));
		const hypotheses = [witness("x", hole(1, x)), witness("flag", definition, Build.Bool)];
		const goal = gt(x, int(0));
		const assignment = solve([{ context: context(...hypotheses), goal }]);

		expect(assignment.get(1)?.body).toEqual(goal);
		expect(assignment.has(2)).toBe(false);
		const vc = Build.forall(
			hypotheses.map(h => h.binding.binder),
			DSL.implies(and(hole(1, x), definition), goal),
		);
		expect(Validity.check(vc, assignment).tag).toBe("unknown");
	});

	it("keeps the requirement open when a remaining premise depends on the predicate", () => {
		const flag = Build.var_("flag", Build.Bool);
		const premise = and(eq(flag, Build.hole(2, x)), eq(flag, Build.bool(true)));
		const scope = context(witness("x", hole(1, x)), witness("flag", premise, Build.Bool));
		expect(solve([{ context: scope, goal: gt(x, int(0)) }]).size).toBe(0);
	});

	it("accumulates conjuncts and guards under one formal parameter", () => {
		const scope = context(witness("x", hole(1, x)));
		const guarded = context(witness("y", and(hole(1, y), gt(y, int(2)))));
		const assignment = solve([
			{ context: scope, goal: gt(x, int(0)) },
			{ context: scope, goal: lt(x, int(10)) },
			{ context: guarded, goal: lt(y, int(5)) },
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
		const scope = context(witness("x", hole(1, x)));
		const assignment = solve([
			{ context: scope, goal: gt(x, int(0)) },
			{ context: scope, goal: eq(y, y) },
		]);
		expect(assignment.get(1)?.body).toEqual(gt(x, int(0)));
	});

	it("selects the innermost eligible assumption and projects a fresh alias", () => {
		const scope = context(witness("x", and(hole(1, x), hole(2, x))), witness("y", and(hole(3, y), eq(y, x))));
		const assignment = solve([{ context: scope, goal: gt(x, int(0), "argument") }]);
		expect(assignment.get(2)?.body).toEqual(gt(x, int(0), "argument"));
		expect(assignment.get(1)?.body).toEqual(DSL.T);
		expect(assignment.get(3)?.body).toEqual(DSL.T);
	});

	it("keeps dependent premises and independent callback goals open", () => {
		const assignment = solve([
			{ context: context(witness("x", hole(1, x))), goal: hole(2, x) },
			{ context: context(witness("x", hole(2, x))), goal: gt(x, int(0)) },
			{ context: context(), goal: hole(3, int(1)) },
		]);
		expect([...assignment.keys()]).toEqual([2]);
		expect(assignment.get(2)?.body).toEqual(gt(x, int(0)));
		expect(Validity.check(hole(3, int(1)), assignment).tag).toBe("unknown");
	});

	it("recognizes reflexive goals and guards from different source locations", () => {
		const premise = DSL.not(gt(x, int(0), "premise comparison"), "premise");
		const scope = context(witness("x", and(hole(1, x), premise)));
		const concrete = DSL.lt(x, int(10));
		const assignment = solve([
			{ context: context(witness("x", hole(1, x))), goal: concrete },
			{ context: scope, goal: hole(1, x) },
			{ context: scope, goal: DSL.not(gt(x, int(0), "goal comparison"), "goal") },
			{ context: context(), goal: hole(1, int(1)) },
		]);
		expect(assignment.get(1)?.body).toEqual(concrete);
	});

	it.each([
		{ context: context(witness("x", hole(1, int(0)))), goal: gt(x, int(0)) },
		{ context: context(witness("x", hole(1, x)), witness("x")), goal: gt(x, int(0)) },
		{ context: context(witness("x", hole(1, x)), witness("y", gt(y, int(0)))), goal: lt(x, int(1)) },
		{ context: context(witness("x", hole(1, x))), goal: Build.exists([{ name: "y", sort: Build.Int }], gt(y, x)) },
		{ context: context(witness("x", hole(1, x))), goal: DSL.not(hole(1, int(0))) },
	])("leaves a requirement outside the direct fragment open: $goal.tag", constraint => {
		expect(solve([constraint]).size).toBe(0);
	});
});
