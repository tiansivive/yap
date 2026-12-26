import { describe, expect, it } from "vitest";
import { Build } from "../../../ivl/build";
import * as DSL from "../../../ivl/dsl";
import * as EUF from "../index";

describe("EUF term interning", () => {
	it("reuses the same enode for identical variables", () => {
		const first = EUF.Intern.term(EUF.Intern.empty, DSL.x);
		const second = EUF.Intern.term(first.state, DSL.x);

		expect(second.id).toBe(first.id);
		expect(second.state.nodes.size).toBe(1);
	});

	it("includes the callee and argument as children of an application", () => {
		const { state, id } = EUF.Intern.term(EUF.Intern.empty, Build.app("f", [DSL.x], Build.Int));
		const f = EUF.Intern.find(state, "f", []);
		const x = EUF.Intern.find(state, "x", []);
		expect(EUF.Intern.lookup(state, id)?.args).toEqual([f, x]);
	});

	it("threads state while interning term pairs", () => {
		const pair = EUF.Intern.pair(EUF.Intern.empty, DSL.x, DSL.y);

		expect(pair.left).not.toBe(pair.right);
		expect(pair.state.nodes.size).toBe(2);
	});

	it("exposes Arena.empty as the shared empty interning state", () => {
		expect(EUF.Arena.empty).toBe(EUF.Intern.empty);
	});
});
