import { describe, expect, it } from "vitest";
import * as DSL from "../../../ivl/dsl";
import { run } from "../index";

describe("formulas", () => {
	it("runs preparation, skolemization, and separation", () => {
		const result = run(DSL.and(DSL.eq(DSL.x, DSL.int(1)), DSL.T));

		expect(result.prepared.tag).toBe("Atom");
		expect(result.skolemized.tag).toBe("Atom");
		expect(result.propositional.tag).toBe("Atom");
	});
});
