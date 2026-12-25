import assert from "node:assert";
import { describe, expect, it, vi } from "vitest";
import * as Eff from "@yap/utils/effects";
import { elaborateModule, type Declaration } from "../../elaboration/__tests__/module";
import * as Metas from "@yap/elaboration/shared/metas";
import { VerificationServiceV2 } from "../V2/service";

const below = String.raw`let below: (n: Num) -> (x: Num [| \v -> v < n |]) -> Num = \n x -> x;`;

describe("Inferred preconditions at the next call", () => {
	it.each([String.raw`\n x -> below n x`, String.raw`\n x -> { let check = \v -> below n v; return check x; }`])("specializes a captured bound in %s", body => {
		const results = verify(`${below}
			let f = ${body};
			let small = f 5;
			let low = small 4;
			let equal = small 5;
			let high = f 10 7;
			let wrong = f 5 7;`);
		expect(results).toEqual({ below: "valid", f: "valid", small: "valid", low: "valid", equal: "invalid", high: "valid", wrong: "invalid" });
	});

	it("keeps the initializer guard on a captured local", () => {
		expect(
			verify(String.raw`${below}
			let good = { let cap: Num = 10; let g = \x -> below cap x; return g 7; };
			let bad = { let cap: Num = 5; let g = \x -> below cap x; return g 7; };`),
		).toEqual({ below: "valid", good: "valid", bad: "invalid" });
	});

	it("preserves a computed argument at the level of the outer parameter", () => {
		expect(
			verify(String.raw`${below}
			let f = \n x -> below (n + 1) x;
			let low = f 5 5;
			let equal = f 5 6;`),
		).toEqual({ below: "valid", f: "valid", low: "valid", equal: "invalid" });
	});

	it("retains a foreign application in a captured bound", () => {
		expect(
			verify(String.raw`${below}
			foreign limit: Num -> Num;
			let f = \n x -> below (limit n) x;
			let low = f 5 ((limit 5) - 1);
			let equal = f 5 (limit 5);`),
		).toEqual({ below: "valid", f: "valid", low: "valid", equal: "invalid" });
	});

	it("keeps both operands of a symbolic remainder until the next call", () => {
		expect(
			verify(String.raw`let bound: (n: Num) -> (x: Num [| \v -> v < (n % 2) |]) -> Num = \n x -> x;
			let f = \n x -> bound n x;
			let odd = f 5 0;
			let even = f 4 0;`),
		).toEqual({ bound: "valid", f: "valid", odd: "valid", even: "invalid" });
	});

	it("carries an inferred state requirement through a second declaration", () => {
		expect(
			verify(String.raw`foreign Fetch: Effect String Num;
			let fetch = \key -> suspend @Fetch key;
			let relay = \key -> fetch key;
			let guarded: (s |- key: String [| \v -> live s Fetch |]) -> Num = \key -> relay key;
			let missing = relay "config";`),
		).toEqual({ fetch: "valid", relay: "valid", guarded: "valid", missing: "invalid" });
	});

	it("specializes both type arguments of a suspended effect", () => {
		expect(
			verify(String.raw`foreign E: Effect Unit Num;
			let f = \(p: Type) (r: Type) (e: Effect p r) (u: p) -> suspend @e u;
			let missing = f Unit Num E !;
			let matching = with E: (\p k -> k 7) in f Unit Num E !;`),
		).toEqual({ f: "valid", missing: "invalid", matching: "valid" });
	});

	it("retains an implicit application of a bound effect constructor", () => {
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const results = verify(String.raw`foreign Limit: Num -> Effect Unit Num;
			let f = \(mk: ((Num [| \v -> true |]) => Effect Unit Num) [| \v -> true |]) (u: Unit) -> suspend @(mk @1) u;
			let missing = f (\n => Limit n) !;
			let matching = with (Limit 1): (\p k -> k 7) in f (\n => Limit n) !;
			let different = with (Limit 2): (\p k -> k 7) in f (\n => Limit n) !;`);
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("Inferred fn as a modal type"));
		warning.mockRestore();
		expect(results).toEqual({ f: "valid", missing: "invalid", matching: "valid", different: "invalid" });
	});

	it("propagates a Boolean formula in argument position", () => {
		expect(
			verify(String.raw`foreign E: Effect Unit Num;
			foreign P: Bool => Bool;
			let f: (s |- u: Unit [| \v -> P @(live s E) |]) -> Num = \u -> 0;
			let g = \u -> f u;
			let h = \u -> g u;`),
		).toEqual({ f: "valid", g: "valid", h: "valid" });
	});

	it("checks a refined payload and defers modal reconstruction to readback", () => {
		const effect = String.raw`foreign E: Effect (Num [| \v -> v > 0 |]) Num;`;
		expect(verify(String.raw`${effect} let f: (s |- u: Unit [| \v -> live s E |]) -> Num = \u -> suspend @E 1;`)).toEqual({ f: "valid" });
		expect(() => verify(String.raw`${effect} let f = \u -> suspend @E u;`)).toThrow("Not Yet Implemented: readback of a modal type argument");
	});

	it("combines obligations and passes them through another inferred function", () => {
		expect(
			verify(String.raw`
			let positive: Num [| \v -> v > 0 |] -> Num = \x -> x;
			let low: Num [| \v -> v < 10 |] -> Num = \x -> x;
			let f = \x -> { positive x; return low x; };
			let g = \x -> f x;
			let left = g 0;
			let inside = g 1;
			let right = g 10;`),
		).toEqual({ positive: "valid", low: "valid", f: "valid", g: "valid", left: "invalid", inside: "valid", right: "invalid" });
	});

	it.each([
		[String.raw`\n u -> suspend @(Limit n) u`, "f 5 !"],
		[String.raw`\n -> suspend @(Limit n) !`, "f 5"],
		[String.raw`\n u -> { let cap: Num = n; let g = \v -> suspend @(Limit cap) v; return g u; }`, "f 5 !"],
		[String.raw`\(e: Effect Unit Num) (u: Unit) -> suspend @e u`, "f (Limit 5) !"],
	])("checks the actual handler identity for %s", (body, call) => {
		expect(
			verify(String.raw`
			foreign Limit: Num -> Effect Unit Num;
			let f = ${body};
			let missing = ${call};
			let matching = with (Limit 5): (\p k -> k 7) in ${call};
			let different = with (Limit 6): (\p k -> k 7) in ${call};`),
		).toEqual({ f: "valid", missing: "invalid", matching: "valid", different: "invalid" });
	});

	it("keeps an unresolved callback obligation open", () => {
		expect(verify(String.raw`let withConfig: (get: String -> Num) -> Num = \get -> get "config";`)).toEqual({ withConfig: "unknown" });
	});
});

function verify(source: string) {
	const service = VerificationServiceV2();
	type Results = { predicates: Metas.Registry; verdicts: Record<string, string> };
	const check = ({ predicates, verdicts }: Results, d: Declaration): Results => {
		assert(d.elaborated, d.error);
		const { tm, ty, ctx, registry } = d.elaborated;
		const { answer } = service.letdec(d.name, tm, ty, ctx, { ...registry, ...predicates });
		assert(!Eff.failed(answer));
		if (answer.validity.tag !== "valid") {
			expect(answer.predicates).toEqual({});
		}
		return { predicates: { ...predicates, ...answer.predicates }, verdicts: { ...verdicts, [d.name]: answer.validity.tag } };
	};
	return elaborateModule(source)
		.declarations.filter(d => d.kind === "let")
		.reduce(check, { predicates: Metas.empty, verdicts: {} }).verdicts;
}
