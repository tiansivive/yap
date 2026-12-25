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
import { Build } from "../solver/ivl";

it("rebinds x in x < n and keeps the captured n", () => {
	const num = NF.Constructors.Atom("Num");
	const ctx = EB.bind(mkCtx(), { type: "Pi", variable: "n" }, num);
	const { answer } = run(ctx, Metas.empty, function* () {
		const hole = yield* EB.Liquid.hole(num);
		const entry = Metas.entry(yield* Metas.registry.get(), hole.val);
		const n = yield* term(NF.Constructors.Rigid(0));
		// Subtyping introduced x one level deeper than the predicate's own binder.
		const param = { name: "x", sort: Build.Real, level: 2 };
		const body = Build.atom("<", { tag: "Var", ...param }, n);
		const predicate = yield* readback(entry, { param, body });
		const applied = yield* NF.reduce(predicate, yield* NF.evaluate(EB.DSL.num(7)), "Explicit");
		return { n, result: yield* formula(applied) };
	});
	assert(!Eff.failed(answer));
	expect(answer.result).toEqual(Build.atom("<", Build.num(7, Build.Real), answer.n));
});
