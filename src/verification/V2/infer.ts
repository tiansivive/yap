import { pick } from "lodash";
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
	const vc = guards.length ? Build.forall([...binders], Build.implies(Build.and(...guards), result.vc)) : result.vc;
	const validity = Validity.check(vc, assignment);
	if (validity.tag !== "valid" || !assignment.size) {
		return { ...result, assignment, validity, predicates: Metas.empty };
	}

	// Only publish holes owned by this binding. Enclosing predicates still have later uses.
	const checked = yield* Metas.registry.get();
	const solved = yield* Eff.traverse([...assignment], function* ([id, predicate]) {
		const entry = Metas.lookup(initial, id);
		if (entry?.kind !== "Predicate" || entry.solution || entry.meta.lvl < depth) {
			return [];
		}
		const solution = Metas.solution(checked, id) ?? (yield* readback(entry, predicate));
		if (!solution) {
			return [];
		}
		yield* Metas.registry.modify(r => Metas.solve(r, id, solution));
		return [id];
	});
	const predicates: Metas.Registry = pick(yield* Metas.registry.get(), solved.flat());
	return { ...result, assignment, validity, predicates };
}
