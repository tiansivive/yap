import * as Metas from "@yap/elaboration/shared/metas";
import * as Eff from "@yap/utils/effects";
import * as Horn from "../horn";
import { Validity } from "../validity";
import { hypotheses, reader, type Verification } from "./effects";
import { readback } from "./logic/readback";
import type { VerificationArtefacts } from "./types";

export type Inference = VerificationArtefacts & { assignment: Horn.Assignment; validity: Validity; predicates: Metas.Registry };

export function* infer(program: Verification<VerificationArtefacts>): Verification<Inference> {
	const depth = (yield* reader.ask()).env.length;
	const premises = yield* hypotheses.asks(context => context.premises.map(p => p.formula));
	const initial = yield* Metas.registry.get();
	const result = yield* program;
	const assignment = Horn.solve(depth, result.constraints);
	const validity = Validity.check(result.vc, assignment, premises);
	if (validity.tag !== "valid" || !assignment.size) {
		return { ...result, assignment, validity, predicates: Metas.empty };
	}

	const checked = yield* Metas.registry.get();
	const entries = yield* Eff.traverse([...assignment], function* ([id, predicate]) {
		const entry = Metas.lookup(initial, id);
		if (entry?.kind !== "Predicate" || entry.solution) {
			return [];
		}
		const solution = Metas.solution(checked, id) ?? (yield* readback(entry, predicate));
		return [{ ...entry, solution }];
	});
	const predicates = entries.flat().reduce<Metas.Registry>(Metas.register, Metas.empty);
	yield* Metas.registry.modify(r => ({ ...r, ...predicates }));
	return { ...result, assignment, validity, predicates };
}
