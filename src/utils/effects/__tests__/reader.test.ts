import { describe, expect, it } from "vitest";

import * as Eff from "@yap/utils/effects";

const env = Eff.reader<string>();

describe("reader", () => {
	it("returns the value projected from the initial environment", () => {
		const length = env.asks(value => value.length);
		expect(env.run("outer", length)).toBe(5);
	});

	it("restores the surrounding environment after a fresh scope", () => {
		function* program() {
			const inner = yield* env.under("inner", env.ask());
			return [inner, yield* env.ask()];
		}

		expect(env.run("outer", program())).toEqual(["inner", "outer"]);
	});

	it("forwards reads from another namespace to the enclosing run", () => {
		const other = Eff.reader<string, "Other">("Other");

		function* program() {
			return [yield* env.ask(), yield* other.ask()];
		}

		expect(other.run("outer", env.under("inner", program()))).toEqual(["inner", "outer"]);
	});
});
