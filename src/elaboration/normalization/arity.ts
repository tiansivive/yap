import * as NF from "./syntax/term";
import * as EB from "@yap/elaboration";
import { match } from "ts-pattern";

import type { Evaluation } from "./effects";
import * as NbE from "./nbe";
import { apply, view, View } from "./evaluation.v2";

const { Patterns } = NF;

/**
 * Walk an App spine to its head.
 */
function* head(v: NF.Value): Evaluation<NF.Value> {
	const { value } = yield* view(v);

	return yield* match(value)
		.with(Patterns.App, ({ func }) => head(func))
		.otherwise(function* (x) {
			return x;
		});
}

/**
 * A type's head is "inert" when it cannot reduce to a Pi regardless of what
 * information becomes available. Concrete type constructors (Lit, Foreign) are
 * inert. Stuck rigids (Bound applied to args), unsolved metas, and stuck
 * eliminations are NOT inert — they could potentially hide more Pi binders.
 */
export function* inert(ty: NF.Value): Evaluation<boolean> {
	return yield* match(yield* view(ty))
		.with(View.Flex, View.Blocked(), View.Sealed(Patterns.Pi), View.Sealed(Patterns.Psi), View.Sealed(Patterns.Phi), function* () {
			return false;
		})
		.with(View.Sealed(Patterns.Modal), ({ value }) => inert(value.value))
		.with(View.Sealed(Patterns.App), View.Symbolic(Patterns.App), function* ({ value: app }) {
			return match(yield* head(app.func))
				.with(Patterns.Rigid, Patterns.Flex, () => false)
				.otherwise(() => true);
		})
		.otherwise(function* () {
			return true;
		});
}

/** Keep only the binder shape. Annotations can refer to rigids opened during this walk. */
export function* binders(ty: NF.Value): Evaluation<NF.Telescope> {
	return yield* match(yield* view(ty))
		.with(View.Sealed(Patterns.Pi), View.Sealed(Patterns.Psi), View.Sealed(Patterns.Phi), function* ({ value: { binder, closure } }) {
			const ctx = yield* NbE.Env.ask();
			const body = yield* apply(binder, closure, NF.Constructors.Rigid(ctx.env.length));
			const tail = yield* NbE.Env.local(_ => EB.bind(ctx, binder, binder.annotation), binders(body));
			const param: NF.Parameter = binder.type === "Pi" ? { type: binder.type, icit: binder.icit } : { type: binder.type };
			return [param, ...tail];
		})
		.otherwise(function* () {
			if (!(yield* inert(ty))) {
				throw new Error("Foreign type has undecidable arity: head is not inert");
			}
			return [];
		});
}
