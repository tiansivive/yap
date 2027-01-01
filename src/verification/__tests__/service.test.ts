import assert from "node:assert";
import { describe, expect, it } from "vitest";
import { isMatching, match } from "ts-pattern";

import * as Eff from "@yap/utils/effects";
import { elaborateModule } from "../../elaboration/__tests__/module";
import { VerificationServiceV2 } from "../V2/service";
import { Build, DSL, Print } from "../solver/ivl";
import type { Constraint } from "../solver/ivl/context";
import { Validity } from "../validity";
import { calls } from "./constraints";

const below = String.raw`foreign below: (n: Num) -> (x: Num [| \v -> v < n |]) -> Num;`;

describe("Verification scope", () => {
	it.each([
		[5, "valid"],
		[0, "invalid"],
	] as const)("checks the inferred precondition of a local function at g %s", (arg, expected) => {
		const { validity } = verify(String.raw`
			foreign pos: (x: Num [| \v -> 0 < v |]) -> Num;
			let f = { let g = \y -> pos y; return g ${arg}; };
		`);
		expect(validity.tag).toBe(expected);
	});

	it.each([
		String.raw`\x -> { let g = \y -> pos y; return g x; }`,
		String.raw`\(n: Num [| \v -> 0 < v |]) x -> { let g = \y -> { pos n; return pos y; }; return g x; }`,
	])("uses the inferred precondition of g while checking g x in %s", body => {
		const { constraints, assignment, validity } = verify(String.raw`
			foreign pos: (x: Num [| \v -> 0 < v |]) -> Num;
			let f = ${body};
		`);
		expect(validity.tag).toBe("valid");
		const y = [...assignment.values()].find(p => p.param.name.startsWith("y!"));
		const x = [...assignment.values()].find(p => p.param.name.startsWith("x!"));
		assert(y && x);
		const required = DSL.lt(Build.num(0, Build.Real), Build.var_(x.param.name, Build.Real));
		expect(bounds(constraints)).toContainEqual(required);
		expect(y.body).toEqual(DSL.lt(Build.num(0, Build.Real), Build.var_(y.param.name, Build.Real)));
		expect(x.body).toEqual(required);
	});

	it.each([
		[4, "valid"],
		[5, "invalid"],
	] as const)("checks the captured first argument of g 5 %s", (arg, expected) => {
		const { validity } = verify(String.raw`${below} let f = { let g = \x y -> below x y; return g 5 ${arg}; };`);
		expect(validity.tag).toBe(expected);
	});

	it("uses the precondition of g 5 when g captures the enclosing parameter n", () => {
		const { constraints, assignment, validity } = verify(String.raw`${below} let f = \n -> { let g = \y -> below n y; return g 5; };`);
		expect(validity.tag).toBe("valid");
		const n = [...assignment.values()].find(p => p.param.name.startsWith("n!"));
		assert(n);
		const required = DSL.lt(Build.num(5, Build.Real), Build.var_(n.param.name, Build.Real));
		expect(bounds(constraints)).toContainEqual(required);
		expect(n.body).toEqual(required);
	});

	it("specializes the second precondition of g 5 z at the first argument", () => {
		const { assignment, validity } = verify(String.raw`${below} let f = \z -> {let g = \x y -> below x y; return g 5 z; };`);
		expect(validity.tag).toBe("valid");
		const input = [...assignment.values()].find(p => p.param.name.startsWith("z!"));
		assert(input);
		expect(input.body).toEqual(DSL.lt(Build.var_(input.param.name, Build.Real), Build.num(5, Build.Real)));
		expect(input.captures.size).toBe(0);
	});

	it("carries a numeric argument across an earlier callback in the local function", () => {
		const { assignment, validity } = verify(String.raw`${below} let f = \z -> {let g = \x (h: Num -> Num) y -> below x y; return g 5 (\a -> a) z; };`);
		expect(validity.tag).toBe("valid");
		const input = [...assignment.values()].find(p => p.param.name.startsWith("z!"));
		assert(input);
		expect(input.body).toEqual(DSL.lt(Build.var_(input.param.name, Build.Real), Build.num(5, Build.Real)));
	});

	it.each([String.raw`let f = \n -> (5 : Num [| \v -> v < n |]);`, String.raw`${below} let f = \n -> below n 5;`])(
		"infers 5 < n while retaining the literal equality in the original VC for %s",
		source => {
			const { vc, assignment, validity } = verify(source);
			const input = [...assignment.values()].find(p => p.param.sort.tag === "Real");
			assert(input);

			expect(Print.formula(vc)).toMatch(/\(= \S+ 5\)/);
			expect(Validity.check(vc).tag).toBe("unknown");
			expect(input.body).toEqual(Build.atom("<", Build.num(5, Build.Real), Build.var_(input.param.name, Build.Real)));
			expect(validity.tag).toBe("valid");
		},
	);

	it.each(["pos x; let y = 10; return below y x;", "let checked = pos x; return below 10 x;"])(
		"combines both bounds on x across a local definition in %s",
		statements => {
			const { vc, assignment, validity, constraints } = verify(String.raw`
				${below}
				foreign pos: (x: Num [| \v -> 0 < v |]) -> Num;
				let f = \x -> { ${statements} };
			`);
			expect(validity.tag).toBe("valid");
			const input = [...assignment.values()].find(p => p.param.sort.tag === "Real");
			assert(input);
			const x = Build.var_(input.param.name, Build.Real);
			const lower = DSL.lt(Build.num(0, Build.Real), x);
			const upper = DSL.lt(x, Build.num(10, Build.Real));
			expect(bounds(constraints)).toEqual([lower, upper]);
			expect(input.body).toEqual(DSL.and(lower, upper));
			expect(input.captures.size).toBe(0);
			expect(Validity.check(vc, assignment).tag).toBe("valid");
		},
	);

	it("infers 0 < x and x < y for the two arguments of up", () => {
		const { constraints, assignment, validity } = verify(String.raw`
			foreign up: (x: Num [| \v -> 0 < v |]) -> (y: Num [| \v -> x < v |]) -> Num;
			let f = \x y -> up x y;
		`);
		const inputs = [...assignment.values()].filter(p => p.param.sort.tag === "Real");
		const outer = inputs.find(p => p.captures.size === 0);
		const inner = inputs.find(p => p.captures.size === 1);
		assert(outer && inner);
		const x = Build.var_(outer.param.name, Build.Real);
		const y = Build.var_(inner.param.name, Build.Real);
		const lower = DSL.lt(Build.num(0, Build.Real), x);
		const increasing = DSL.lt(x, y);
		expect(bounds(constraints)).toEqual([lower, increasing]);
		expect(outer.body).toEqual(lower);
		expect(inner.body).toEqual(increasing);
		expect([...inner.captures.keys()]).toEqual([outer.param.name]);
		expect(validity.tag).toBe("valid");
	});

	it("retains both 0 < x and the open callback precondition on x", () => {
		const { constraints, assignment, validity } = verify(String.raw`
			foreign pos: (x: Num [| \v -> 0 < v |]) -> Num;
			let f = \(get: Num -> Num) x -> { pos x; return get x; };
		`);
		const bound = constraints.find(({ goal }) => goal.formula.tag === "Atom" && goal.formula.op === "<");
		assert(bound);
		const input = bound.context.assumptions.find(a => a.parameter.binder.sort.tag === "Real");
		assert(input);
		const x = Build.var_(input.parameter.binder.name, Build.Real);
		expect(bound.goal.formula).toEqual(DSL.lt(Build.num(0, Build.Real), x));
		const callback = calls(constraints).find(({ hole }) => hole.kappa !== input.kappa && isMatching(x, hole.arg));
		assert(callback);
		expect(callback.context.assumptions).toContainEqual(input);
		expect(assignment.has(input.kappa)).toBe(false);
		expect(validity.tag).toBe("unknown");
	});

	it("uses the original parameter when a local has the same predicate", () => {
		const { assignment, validity } = verify(String.raw`
			foreign pos: (x: Num [| \v -> 0 < v |]) -> Num;
			let f = \x -> { let z = x; return pos z; };
		`);
		const input = [...assignment.values()].find(p => p.param.sort.tag === "Real");
		assert(input);
		expect(input.body).toEqual(DSL.lt(Build.num(0, Build.Real), Build.var_(input.param.name, Build.Real)));
		expect(validity.tag).toBe("valid");
	});

	it.each([
		[String.raw`\n x -> below n x`, "inner < outer"],
		[String.raw`\n x -> below x n`, "outer < inner"],
	] as const)("captures the outer argument in %s", (body, expected) => {
		const { vc, assignment } = verify(String.raw`${below} let f = ${body};`);
		const inputs = [...assignment.values()].filter(p => p.param.sort.tag === "Real");
		const n = inputs.find(p => p.body.tag === "True");
		const x = inputs.find(p => p.captures.size === 1);
		assert(n && x);
		expect([...x.captures.keys()]).toEqual([n.param.name]);
		const inner = Build.var_(x.param.name, Build.Real);
		const outer = Build.var_(n.param.name, Build.Real);
		expect(x.body).toEqual(expected === "inner < outer" ? DSL.lt(inner, outer) : DSL.lt(outer, inner));
		expect(Validity.check(vc, assignment).tag).toBe("valid");
	});

	it("rejects a closed call at the strict upper bound", () => {
		const { validity, assignment } = verify(`${below} let bad = below 5 5;`);
		expect(validity.tag).toBe("invalid");
		expect(assignment.size).toBe(0);
	});

	it.each([
		[1, "valid"],
		[0, "invalid"],
	] as const)("checks numeric branch guards with fallback %s", (fallback, expected) => {
		const vc = checked(String.raw`let f: Num -> Num [| \r -> r > 0 |] = \x -> match (x > 0) | true -> x | false -> ${fallback};`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it.each([
		["x == x", "valid"],
		["{ let flag = x == x; return flag; }", "valid"],
		["x == 0", "invalid"],
	] as const)("verifies the Boolean result contract for %s", (body, expected) => {
		const vc = checked(String.raw`let f: Num -> Bool [| \r -> r |] = \x -> ${body};`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it("retains the parameter in a local binding's refinement", () => {
		const vc = checked(String.raw`let compute: (input: Num) -> Num [| \r -> r == (input * 2) |] = \input -> {
			let doubled = input * 2;
			return doubled;
		};`);

		expect(Validity.check(vc).tag).toBe("valid");
	});

	it.each(["x", "n"])("preserves equality contracts with parameter %s", parameter => {
		const valid = checked(`let next: (${parameter}: Num) -> Num [| \\r -> r == (${parameter} + 1) |] = \\${parameter} -> ${parameter} + 1;`);
		const invalid = checked(`let next: (${parameter}: Num) -> Num [| \\r -> r == (${parameter} + 1) |] = \\${parameter} -> ${parameter};`);

		expect(Validity.check(valid).tag).toBe("valid");
		expect(Validity.check(invalid).tag).toBe("invalid");
	});

	it("keeps a result contract tied to the parameter when a local binding shadows it", () => {
		const vc = checked(String.raw`let f: (x: Num) -> Num [| \r -> r == x |] = \x -> { let x = 0; return x; };`);

		expect(Validity.check(vc).tag).toBe("invalid");
	});

	it("resolves a recursive reference at the declaration's binder", () => {
		const vc = checked(String.raw`let again: Num -> Num = \input -> again input;`);

		expect(Validity.check(vc).tag).toBe("valid");
	});

	it.each([
		["input", "valid"],
		["0", "invalid"],
	] as const)("checks a dependent result contract for %s", (body, expected) => {
		const vc = checked(String.raw`let same: (input: Num) -> Num [| \result -> result == input |] = \input -> ${body};`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it.each([
		["1", "valid"],
		["0", "invalid"],
	] as const)("retains the value of a literal local initialized with %s", (value, expected) => {
		const vc = checked(String.raw`let f: Num -> Num [| \r -> r > 0 |] = \x -> { let a = ${value}; return a; };`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it.each([
		["input", "valid"],
		["0", "invalid"],
	] as const)("retains the equality of a local alias initialized with %s", (value, expected) => {
		const vc = checked(String.raw`let copy: (input: Num) -> Num [| \r -> r == input |] = \input -> { let alias = ${value}; return alias; };`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it.each([
		["x + 1", "valid"],
		["x - 1", "invalid"],
	] as const)("opens a refined parameter while checking %s", (body, expected) => {
		const vc = checked(String.raw`let f: Num [| \n -> n > 0 |] -> Num [| \r -> r > 1 |] = \x -> ${body};`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it.each([
		["Num [| \\n -> n > 0 |]", "valid"],
		["Num", "invalid"],
	] as const)("checks an explicitly refined local initialized from %s", (input, expected) => {
		const vc = checked(String.raw`let f: ${input} -> Num [| \r -> r > 0 |] = \x -> { let a: Num [| \v -> v > 0 |] = x; return a; };`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it("checks an impossible initializer independently of the continuation's assumptions", () => {
		const vc = checked(String.raw`let f: Num -> Num = \x -> { let a: Num [| \n -> false |] = 0; return 1; };`);

		expect(Validity.check(vc).tag).toBe("invalid");
	});

	it("preserves facts through two inferred arithmetic locals", () => {
		const vc = checked(String.raw`let f: (x: Num) -> Num [| \r -> r == ((x * 2) + 10) |] = \x -> {
			let doubled = x * 2;
			let added = doubled + 10;
			return added;
		};`);

		expect(Validity.check(vc).tag).toBe("valid");
	});

	it.each([
		["x + 1", "valid"],
		["x + 2", "invalid"],
	] as const)("retains %s through a nested block and shadowing", (value, expected) => {
		const vc = checked(String.raw`let f: (x: Num) -> Num [| \r -> r == (x + 1) |] = \x -> {
			let a = { let b = ${value}; return b; };
			let x = 0;
			return a;
		};`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it.each([
		["y", "valid"],
		["x", "invalid"],
	] as const)("preserves a later parameter through local shadowing when retaining %s", (value, expected) => {
		const vc = checked(String.raw`let f: (x: Num) -> (y: Num) -> Num [| \r -> r == y |] = \x -> \y -> {
			let a = x + 1;
			let saved = ${value};
			let y = 0;
			return saved;
		};`);

		expect(Validity.check(vc).tag).toBe(expected);
	});

	it("checks an expression in its elaborated scope", () => {
		const { validity } = verify(String.raw`(\(input: Num) -> input);`);

		expect(validity.tag).toBe("valid");
	});
});

function bounds(constraints: readonly Constraint[]) {
	return constraints.map(c => c.goal.formula).filter(f => f.tag === "Atom" && f.op === "<");
}

const checked = (source: string) => verify(source).vc;

const verify = (source: string) => {
	const declaration = elaborateModule(source).declarations.at(-1);
	assert(declaration);
	const { name, kind, elaborated, error } = declaration;
	assert(elaborated, error);
	const { tm, ty, ctx, registry } = elaborated;
	const svc = VerificationServiceV2();
	const { answer } = match(kind)
		.with("let", () => svc.letdec(name, tm, ty, ctx, registry))
		.otherwise(() => svc.check(tm, ty, ctx, registry));
	assert(!Eff.failed(answer));
	return answer;
};
