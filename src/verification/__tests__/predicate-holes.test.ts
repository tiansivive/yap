import assert from "node:assert";
import { describe, expect, it } from "vitest";
import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Eff from "@yap/utils/effects";
import { mkCtx } from "../../elaboration/inference/__tests__/util";
import { run } from "../V2/effects";
import { scope, term } from "../V2/logic/translate";
import { Build, type IVL } from "../solver/ivl";
import { Solver } from "../solver/v2/solver";
import { Validity } from "../validity";

describe("Open predicate translation", () => {
	it("keeps a predicate's argument inside an ordinary application", () => {
		const ctx = mkCtx();
		const { answer } = run(ctx, {}, function* () {
			const bool = EB.DSL.type("Bool");
			const unary = EB.Constructors.Pi("x", "Explicit", bool, bool);
			const predicate = yield* EB.Liquid.hole(yield* NF.evaluate(bool));
			const applied = yield* NF.reduce(NF.Constructors.Flex(predicate), yield* NF.evaluate(EB.DSL.bool(true)), "Explicit");
			const f = NF.Constructors.Rigid(ctx.env.length);
			const result = yield* scope("f", { type: "Pi", variable: "f" }, yield* NF.evaluate(unary), term(NF.Constructors.App(f, applied, "Explicit")));
			return { result, predicate };
		});
		assert(!Eff.failed(answer));
		const { result, predicate } = answer;
		expect(result).toEqual(Build.app(Build.var_("f", Build.fn([Build.Bool], Build.Bool)), [Build.hole(predicate.val, Build.bool(true))], Build.Bool));
	});

	it("reports the blocking predicate when the concrete solver receives an open formula", () => {
		const predicateId = 7;
		const hole = Build.hole(predicateId, Build.bool(false));
		const x = Build.var_("x", Build.Bool);
		const open = Build.atom("=", x, hole);
		const row = Build.row(Build.rowExtend("field", Build.prop(open), Build.rowEmpty), Build.Row);
		const nested = Build.atom("=", Build.app("f", [row], Build.Bool), x);
		expect(Solver.check(nested)).toEqual({ tag: "unknown", reason: `Unsolved predicate ?${predicateId}` });
	});

	it("reads a solved predicate at its actual argument inside an application", () => {
		const kappa = 7;
		const param = { name: "x", sort: Build.Int };
		const positive = Build.atom(">", Build.var_(param.name, param.sort), Build.num(0, Build.Int));
		const assignment = new Map([[kappa, { param, body: positive, captures: new Map() }]]);
		const wrapped = (arg: IVL.Term) => Build.app("f", [Build.num(3, Build.Int), arg], Build.Int);
		const input = Build.hole(kappa, Build.num(-1, Build.Int));
		const formula = Build.atom("=", wrapped(input), wrapped(Build.bool(false)));
		expect(Validity.check(formula, assignment).tag).toBe("valid");
		expect(Validity.check(formula).tag).toBe("unknown");
	});

	it.each([
		[NF.Constructors.External("test", NF.Foreign.explicit(1)), /Missing or incompatible foreign signature for test/],
		[NF.Constructors.Var({ type: "Label", name: "field" }), /Unsupported Label variable "field"/],
		[NF.Constructors.Flex(EB.Meta(120, 0)), /unregistered meta \?120/],
	] as const)("reports the unsupported application head (%#)", (head, diagnostic) => {
		expect(() => run(mkCtx(), {}, () => term(NF.Constructors.App(head, NF.Type, "Explicit")))).toThrow(diagnostic);
	});
});
