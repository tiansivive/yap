import assert from "node:assert";
import { expect, it } from "vitest";

import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Metas from "@yap/elaboration/shared/metas";
import * as Eff from "@yap/utils/effects";
import { mkCtx } from "../../elaboration/inference/__tests__/util";
import { run } from "../V2/effects";
import { readback } from "../V2/logic/readback";
import { formula, term } from "../V2/logic/translate";
import * as Horn from "../horn";
import { Build, DSL } from "../solver/ivl";
import { contextAt, hole, local, witness } from "./constraints";

it("rebinds x in x < n and keeps the captured n", () => {
	const num = NF.Constructors.Atom("Num");
	const ctx = EB.bind(mkCtx(), { type: "Pi", variable: "n" }, num);
	const { answer } = run(ctx, Metas.empty, function* () {
		const hole = yield* EB.Liquid.hole(num);
		const entry = Metas.entry(yield* Metas.registry.get(), hole.val);
		const n = yield* term(NF.Constructors.Rigid(0));
		assert(n.tag === "Var");
		const param = { name: "x", sort: Build.Real };
		const body = DSL.lt(Build.var_("x", Build.Real), n);
		const predicate = yield* readback(entry, { param, body, captures: new Map([[n.name, 0]]) });
		const applied = yield* NF.reduce(predicate, yield* NF.evaluate(EB.DSL.num(7)), "Explicit");
		return { n, result: yield* formula(applied) };
	});
	assert(!Eff.failed(answer));
	expect(answer.result).toEqual(Build.atom("<", Build.num(7, Build.Real), answer.n));
});

it("closes requirements from different clauses over both captured locals", () => {
	const num = NF.Constructors.Atom("Num");
	const ctx = ["n", "m"].reduce((ctx, variable) => EB.bind(ctx, { type: "Pi", variable }, num), mkCtx());
	const { answer } = run(ctx, Metas.empty, function* () {
		const kappa = yield* EB.Liquid.hole(num);
		const entry = Metas.entry(yield* Metas.registry.get(), kappa.val);
		const n = yield* term(NF.Constructors.Rigid(0));
		const m = yield* term(NF.Constructors.Rigid(1));
		assert(n.tag === "Var" && m.tag === "Var");
		const locals = [local(n.name, 0, undefined, Build.Real), local(m.name, 1, undefined, Build.Real)];
		const x = Build.var_("x", Build.Real);
		const y = Build.var_("y", Build.Real);
		const assignment = yield* Horn.solve([
			{ context: contextAt(kappa.lvl, ...locals, witness("x", hole(kappa.val, x), Build.Real)), goal: DSL.lt(n, x) },
			{ context: contextAt(kappa.lvl, ...locals, witness("y", hole(kappa.val, y), Build.Real)), goal: DSL.lt(y, m) },
		]);
		const inferred = assignment.get(kappa.val);
		assert(inferred);
		const predicate = yield* readback(entry, inferred);
		const applied = yield* NF.reduce(predicate, yield* NF.evaluate(EB.DSL.num(7)), "Explicit");
		return { n, m, result: yield* formula(applied) };
	});
	assert(!Eff.failed(answer));
	const seven = Build.num(7, Build.Real);
	expect(answer.result).toEqual(DSL.and(DSL.lt(answer.n, seven), DSL.lt(seven, answer.m)));
});
