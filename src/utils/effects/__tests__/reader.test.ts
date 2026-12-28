import { describe, expect, it } from "vitest";

import * as Eff from "@yap/utils/effects";

const env = Eff.reader<string>();

describe("reader", () => {
	it("returns the value projected from the initial environment", () => {
		const [length] = Eff.run(() => env.asks(value => value.length), [env.handlers("outer")]);
		expect(length).toBe(5);
	});

	it("restores the surrounding environment after a local change", () => {
		function* program() {
			const inner = yield* env.local(() => "inner", env.ask());
			return [inner, yield* env.ask()];
		}

		const [result] = Eff.run(program, [env.handlers("outer")]);
		expect(result).toEqual(["inner", "outer"]);
	});

	it("forwards reads from another namespace to the enclosing run", () => {
		const other = Eff.reader<string, "Other">("Other");

		function* program() {
			return [yield* env.ask(), yield* other.ask()];
		}

		const [[result]] = Eff.run(() => Eff.with([env.handlers("inner")], program), [other.handlers("outer")]);
		expect(result).toEqual(["inner", "outer"]);
	});
});
