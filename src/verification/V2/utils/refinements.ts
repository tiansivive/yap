import { isMatching, match, P } from "ts-pattern";

import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Metas from "@yap/elaboration/shared/metas";
import * as R from "@yap/shared/rows";
import * as E from "fp-ts/Either";
import * as Q from "@yap/shared/modalities/multiplicity";

import { Liquid } from "../../modalities";

import { reader, supply, type Verification } from "../effects";
import { scope } from "../logic/translate";

export type ExtractModalitiesFn = (nf: NF.Value, ctx: EB.Context) => Verification<NF.Modalities>;

export const wrapPsiRequirement = (binder: NF.Binder): NF.Value =>
	binder.type === "Psi" && binder.requirement ? NF.Constructors.Modal(binder.annotation, { quantity: Q.Many, liquid: binder.requirement }) : binder.annotation;

/** Add predicate holes at the unrefined inputs of a callback. */
export function* propagate(type: NF.Value, afterState = false): Verification<NF.Value> {
	return yield* match(yield* NF.view(type))
		.with(NF.View.Sealed(NF.Patterns.Modal), function* ({ value: modal }) {
			const inner = yield* propagate(modal.value, afterState);
			// Propagation returns a first-order type by reference and rebuilds each callback.
			if (inner === modal.value) {
				return type;
			}
			const registry = yield* Metas.registry.get();
			return match(yield* NF.view(modal.modalities.liquid))
				.with(
					NF.View.Flex,
					({ value }) => Metas.lookup(registry, value.variable.val)?.kind === "Predicate",
					() => inner,
				)
				.otherwise(() => NF.Constructors.Modal(inner, modal.modalities));
		})
		.with(NF.View.Sealed(NF.Patterns.Psi), function* ({ value: { binder, closure } }) {
			const requirement = binder.requirement ?? NF.Constructors.Flex(yield* EB.Liquid.hole(binder.annotation));
			return yield* propagateBody({ ...binder, requirement }, closure);
		})
		// An explicit source arrow starts with Psi. A bare core Pi (e.g. a resumption) already specifies its domain.
		.with(
			NF.View.Sealed(NF.Patterns.Pi),
			({ value }) => afterState || value.binder.icit === "Implicit",
			function* ({ value: { binder, closure } }) {
				const domain = binder.annotation;
				const annotation = isMatching(NF.View.Sealed(P.union(NF.Patterns.Modal, NF.Patterns.Psi, NF.Patterns.Pi)), yield* NF.view(domain))
					? yield* propagate(domain)
					: NF.Constructors.Modal(domain, { quantity: Q.Many, liquid: NF.Constructors.Flex(yield* EB.Liquid.hole(domain)) });
				return yield* propagateBody({ ...binder, annotation }, closure);
			},
		)
		.otherwise(function* () {
			return type;
		});
}

function* propagateBody(binder: NF.Binder, closure: NF.Closure): Verification<NF.Value> {
	const ctx = EB.bind(yield* reader.ask(), binder, binder.annotation);
	const body = yield* NF.apply(binder, closure, ctx.env[0].nf);
	const result = yield* reader.local(() => ctx, propagate(body, binder.type === "Psi"));
	return NF.mk({ type: "Abs", binder, closure: yield* NF.closeVal(result) });
}

export const selfify = function* (tm: EB.Term, ty: NF.Value): Verification<NF.Value> {
	if (!(yield* isFirstOrder(ty))) {
		return ty;
	}

	const ctx = yield* reader.ask();
	const bound = EB.Constructors.Var({ type: "Bound", index: 0 });
	const self = EB.DSL.eq(bound, yield* NF.quote(ctx.env.length + 1, yield* NF.evaluate(tm)));

	return yield* match(yield* NF.view(ty))
		.with(NF.View.Sealed(NF.Patterns.Modal), function* ({ value: modal }) {
			const liquid = NF.Constructors.Lambda(
				"v",
				"Explicit",
				NF.Constructors.Closure(ctx, EB.DSL.and(yield* body(modal.modalities.liquid, modal.value), self)),
				modal.value,
			);
			return NF.Constructors.Modal(modal.value, { quantity: modal.modalities.quantity, liquid });
		})
		.otherwise(function* () {
			const value = yield* NF.force(ty);
			const liquid = NF.Constructors.Lambda("v", "Explicit", NF.Constructors.Closure(ctx, self), value);
			return NF.Constructors.Modal(value, {
				quantity: Q.One,
				liquid,
			});
		});
};

export const meet = function* (scrutineeTy: NF.Value, patternTy: NF.Value): Verification<NF.Value> {
	const ctx = yield* reader.ask();
	return yield* match([yield* NF.view(scrutineeTy), yield* NF.view(patternTy)])
		.with([NF.View.Sealed({ type: "Existential" }), P._], function* ([{ value: ex }]) {
			const met = yield* reader.local(
				() => ex.body.ctx,
				scope(yield* supply.freshFrom(ex.variable), { type: "Pi", variable: ex.variable }, ex.annotation, meet(ex.body.value, patternTy)),
			);
			return NF.Constructors.Exists(ex.variable, ex.annotation, { ctx: ex.body.ctx, value: met });
		})
		.with([NF.View.Sealed(NF.Patterns.Modal), NF.View.Sealed(NF.Patterns.Modal)], function* ([{ value: sm }, { value: pm }]) {
			const conjoined = NF.Constructors.Lambda(
				"v",
				"Explicit",
				NF.Constructors.Closure(ctx, EB.DSL.and(yield* body(sm.modalities.liquid, sm.value), yield* body(pm.modalities.liquid, pm.value))),
				sm.value,
			);

			return NF.Constructors.Modal(sm.value, {
				quantity: sm.modalities.quantity,
				liquid: conjoined,
			});
		})
		.with([NF.View.Sealed(NF.Patterns.Modal), P._], function* ([{ value: sm }]) {
			const metBase = yield* meet(sm.value, patternTy);
			return NF.Constructors.Modal(metBase, sm.modalities);
		})
		.with([P._, NF.View.Sealed(NF.Patterns.Modal)], function* ([, { value: pm }]) {
			const metBase = yield* meet(scrutineeTy, pm.value);
			return NF.Constructors.Modal(metBase, pm.modalities);
		})
		.with([NF.View.Sealed(NF.Patterns.Pi), NF.View.Sealed(NF.Patterns.Pi)], function* ([{ value: st }, { value: pt }]) {
			const metDomain = yield* meet(st.binder.annotation, pt.binder.annotation);
			const stBody = yield* NF.apply(st.binder, st.closure, NF.Constructors.Rigid(ctx.env.length));
			const ptBody = yield* NF.apply(pt.binder, pt.closure, NF.Constructors.Rigid(ctx.env.length));
			const metCodomain = yield* scope(yield* supply.freshFrom(st.binder.variable), st.binder, st.binder.annotation, meet(stBody, ptBody));

			const xtended = EB.bind(ctx, st.binder, st.binder.annotation);
			const quoted = yield* NF.quote(xtended.env.length, metCodomain);
			return NF.Constructors.Pi(st.binder.variable, st.binder.icit, metDomain, NF.Constructors.Closure(xtended, quoted));
		})
		.with(
			[NF.View.Sealed({ type: "App", arg: { type: "Row" } }), NF.View.Sealed({ type: "App", arg: { type: "Row" } })],
			function* ([{ value: sApp }, { value: pApp }]) {
				const metRow = yield* meetRow(sApp.arg.row, pApp.arg.row);
				return NF.Constructors.App(sApp.func, NF.Constructors.Row(metRow), sApp.icit);
			},
		)
		.otherwise(function* () {
			return patternTy;
		});
};

export const meetRow = function* (sRow: NF.Row, pRow: NF.Row): Verification<NF.Row> {
	return yield* match([sRow, pRow] as const)
		.with([R.Patterns.Empty, P._], function* () {
			return pRow;
		})
		.with([P._, R.Patterns.Empty], function* () {
			return sRow;
		})
		.with([R.Patterns.Tail, P._], function* () {
			return pRow;
		})
		.with([P._, R.Patterns.Tail], function* () {
			return sRow;
		})
		.otherwise(function* (): Verification<NF.Row> {
			const [{ label, value }, ...remaining] = sRow.entries;
			const rest = R.Constructors.Row(remaining, sRow.tail);

			const rewritten = R.rewrite(pRow, label);
			if (E.isLeft(rewritten)) {
				return R.Constructors.Extension(label, value, yield* meetRow(rest, pRow));
			}
			const metValue = yield* meet(value, rewritten.right.value);
			return R.Constructors.Extension(label, metValue, yield* meetRow(rest, rewritten.right.rest));
		});
};

export const extractModalities: ExtractModalitiesFn = function* (nf, ctx) {
	return match(yield* NF.view(nf))
		.with(NF.View.Sealed(NF.Patterns.Modal), ({ value }) => value.modalities)
		.otherwise(() => ({
			quantity: Q.Many,
			liquid: Liquid.Predicate.NeutralNF(NF.Constructors.Lit({ type: "Atom", value: "Unit" }), ctx),
		}));
};

export const isFirstOrder = function* (ty: NF.Value): Verification<boolean> {
	return yield* match(yield* NF.view(ty))
		.with(NF.View.Sealed(NF.Patterns.Modal), ({ value }) => isFirstOrder(value.value))
		.with(NF.View.Sealed(P.union(NF.Patterns.Psi, NF.Patterns.Pi, NF.Patterns.Lambda, NF.Patterns.Sigma, NF.Patterns.SigmaV2, NF.Patterns.Nu)), function* () {
			return false;
		})
		.otherwise(function* () {
			return true;
		});
};

const body = function* (liquid: NF.Value, domain: NF.Value): Verification<EB.Term> {
	const lvl = (yield* reader.ask()).env.length;
	const applied = yield* reader.local(c => EB.bind(c, { type: "Pi", variable: "v" }, domain), NF.reduce(liquid, NF.Constructors.Rigid(lvl), "Explicit"));
	return yield* NF.quote(lvl + 1, applied);
};
