import * as Metas from "@yap/elaboration/shared/metas";
import * as Eff from "@yap/utils/effects";
import * as Horn from "../horn";
import { Validity } from "../validity";
import { Build } from "../solver/ivl";
import { constraints, hypotheses, reader, type Verification } from "./effects";
import { readback } from "./logic/readback";
import type { VerificationArtefacts } from "./types";

export type Inference = VerificationArtefacts & { assignment: Horn.Assignment; validity: Validity; predicates: Metas.Registry };

export function* infer(program: Verification<VerificationArtefacts>): Verification<Inference> {
	const depth = (yield* reader.ask()).env.length;
	const initial = yield* Metas.registry.get();
	const [result, clauses] = yield* constraints.listen(program);
	const assignment = Horn.solve(clauses);
	const { binders, guards } = yield* hypotheses.ask();
	const vc = guards.length ? Build.forall([...binders], Build.implies(Build.and(...guards.map(g => g.formula)), result.vc)) : result.vc;
	const validity = Validity.check(vc, assignment);
	if (validity.tag !== "valid" || !assignment.size) {
		return { ...result, assignment, validity, predicates: Metas.empty };
	}

	// Only publish holes owned by this binding. Enclosing predicates still have later uses.
	const checked = yield* Metas.registry.get();
	const entries = yield* Eff.traverse([...assignment], function* ([id, predicate]) {
		const entry = Metas.lookup(initial, id);
		if (entry?.kind !== "Predicate" || entry.solution || entry.meta.lvl < depth) {
			return [];
		}
		const solution = Metas.solution(checked, id) ?? (yield* readback(entry, predicate));
		return [{ ...entry, solution }];
	});
	const owned = entries.flat();
	const failed = owned.find(entry => !entry.solution);
	if (failed) {
		const reason = `Cannot read back predicate ?${failed.meta.val}`;
		return { ...result, assignment, validity: { tag: "unknown", reason }, predicates: Metas.empty };
	}
	const predicates = owned.reduce<Metas.Registry>(Metas.register, Metas.empty);
	yield* Metas.registry.modify(r => ({ ...r, ...predicates }));
	return { ...result, assignment, validity, predicates };
}
