import { match, P } from "ts-pattern";
import { isEqual } from "lodash";
import * as NF from "@yap/elaboration/normalization";
import * as EB from "@yap/elaboration";
import * as Metas from "@yap/elaboration/shared/metas";
import * as Row from "@yap/shared/rows";
import * as Q from "@yap/shared/modalities/multiplicity";

import type { IVL } from "../solver/ivl/types";
import type { Hypothesis } from "../solver/ivl/context";
import type { VerificationArtefacts } from "./types";
import { Build } from "../solver/ivl/build";
import { Liquid } from "../modalities";
import { wrapPsiRequirement, extractModalities, isFirstOrder } from "./utils/refinements";
import { noCapture, withRowLabels } from "./utils/context";
import { reader, fail, logger, obligations, supply, VC, type Verification } from "./effects";
import { mkSort, formula, bindings, scope } from "./logic/translate";

export const subtype = function* (left: NF.Value, right: NF.Value): Verification<VerificationArtefacts> {
	const ctx = yield* reader.ask();
	const registry = yield* Metas.registry.get();
	const display = NF.probe(ctx, registry);

	yield* logger.enter();
	yield* logger.log(
		"Subtyping:",
		EB.Display.Env(ctx.env),
		display(() => NF.display(left, { deBruijn: true })),
		"<:",
		display(() => NF.display(right, { deBruijn: true })),
	);

	const result = yield* dispatch(left, right);

	yield* logger.exit();
	return result;
};

const dispatch = function* (left: NF.Value, right: NF.Value): Verification<VerificationArtefacts> {
	const ctx = yield* reader.ask();
	const registry = yield* Metas.registry.get();
	const [a, b] = [yield* NF.view(left), yield* NF.view(right)];

	return yield* match([a, b])
		.with([NF.View.Blocked(), P._], ([left, right]) => subtype(left.value, right.value))
		.with([P._, NF.View.Blocked()], ([left, right]) => subtype(left.value, right.value))
		.with([NF.View.Sealed(), P._], ([left, right]) => structural(left.value, right.value))
		.with([P._, NF.View.Sealed()], ([left, right]) => structural(left.value, right.value))
		.with([NF.View.Flex, P._], function* ([flex]) {
			const solution = Metas.solution(registry, flex.value.variable.val);
			if (!solution) {
				throw new Error("Unbound meta variable in subtype");
			}
			return yield* subtype(solution, right);
		})
		.with([P._, NF.View.Flex], function* ([, flex]) {
			const solution = Metas.solution(registry, flex.value.variable.val);
			if (!solution) {
				throw new Error("Unbound meta variable in subtype");
			}
			return yield* subtype(left, solution);
		})
		.with([NF.View.Rigid, NF.View.Rigid], function* ([rigid1, rigid2]) {
			if (rigid1.value.variable.lvl === rigid2.value.variable.lvl) {
				return VC.trivial;
			}
			throw new Error("Rigid variables do not match in subtype");
		})
		.with([NF.View.Rigid, P._], function* ([rigid]) {
			const entry = ctx.env[EB.lvl2idx(ctx, rigid.value.variable.lvl)];
			if (!entry) {
				throw new Error("Unbound variable in subtype");
			}
			return yield* subtype(entry.nf, right);
		})
		.with([P._, NF.View.Rigid], function* ([, rigid]) {
			const entry = ctx.env[EB.lvl2idx(ctx, rigid.value.variable.lvl)];
			if (!entry) {
				throw new Error("Unbound variable in subtype");
			}
			return yield* subtype(left, entry.nf);
		})
		.otherwise(() => unsupported(left, right));
};

const unsupported = function* (a: NF.Value, b: NF.Value): Verification<never> {
	const ctx = yield* reader.ask();
	const registry = yield* Metas.registry.get();
	const display = NF.probe(ctx, registry);

	yield* logger.log(
		"Subtype not implemented for",
		display(() => NF.display(a)),
		"<:",
		display(() => NF.display(b)),
	);
	throw new Error(`Subtype not implemented for ${display(() => NF.display(a))} <: ${display(() => NF.display(b))}`);
};

const structural = function* (a: NF.Value, b: NF.Value): Verification<VerificationArtefacts> {
	const ctx = yield* reader.ask();
	const registry = yield* Metas.registry.get();
	const display = NF.probe(ctx, registry);

	const [left, right] = [NF.unwrapNeutral(a), NF.unwrapNeutral(b)];
	return yield* match([left, right])
		.with([NF.Patterns.Any, P._], function* ([, b]) {
			yield* logger.log(
				"subtype: Any <:",
				display(() => NF.display(b)),
				"— treating as trivially true (stub)",
			);
			return VC.trivial;
		})
		.with([P._, NF.Patterns.Any], function* ([a]) {
			yield* logger.log(
				"subtype:",
				display(() => NF.display(a)),
				"<: Any — treating as trivially true (stub)",
			);
			return VC.trivial;
		})
		.with([NF.Patterns.Lit, NF.Patterns.Lit], function* ([{ value: v1 }, { value: v2 }]) {
			return isEqual(v1, v2) ? VC.trivial : { ...VC.trivial, vc: Build.false_() };
		})
		.with([NF.Patterns.Rigid, NF.Patterns.Rigid], function* ([rigid1, rigid2]) {
			if (rigid1.variable.lvl === rigid2.variable.lvl) {
				return VC.trivial;
			}
			throw new Error("Rigid variables do not match in subtype");
		})
		.with([NF.Patterns.Row, NF.Patterns.Row], function* ([a, b]) {
			return yield* contains(b.row, a.row);
		})
		.with([NF.Patterns.Indexed, NF.Patterns.Indexed], function* ([a, b]) {
			const domainA = a.func.func.arg;
			const codomainA = a.func.arg;
			const domainB = b.func.func.arg;
			const codomainB = b.func.arg;
			const vcDom = yield* subtype(domainA, domainB);
			const vcCod = yield* subtype(codomainA, codomainB);
			return VC.and(vcDom, vcCod);
		})
		.with([NF.Patterns.Schema, NF.Patterns.HashMap], function* ([schema, hashmap]) {
			const codomain = hashmap.func.arg;
			return yield* Row.fold(
				schema.arg.row,
				function* (val: NF.Value, _lbl: string, acc: Verification<VerificationArtefacts>): Verification<VerificationArtefacts> {
					const vc = yield* subtype(val, codomain);
					const unwrapped = yield* acc;
					return VC.and(unwrapped, vc);
				},
				(_: unknown, acc: Verification<VerificationArtefacts>) => acc,
				(function* () {
					return VC.trivial;
				})(),
			);
		})
		.with([NF.Patterns.Sigma, NF.Patterns.Sigma], function* ([a, b]) {
			const vc = yield* subtype(a.binder.annotation, b.binder.annotation);
			const bodyA = yield* NF.apply(a.binder, a.closure, a.binder.annotation);
			const bodyB = yield* NF.apply(b.binder, b.closure, b.binder.annotation);
			const vcBody = yield* subtype(bodyA, bodyB);
			return VC.and(vc, vcBody);
		})
		.with([NF.Patterns.SigmaV2, NF.Patterns.SigmaV2], function* ([a, b]) {
			const lvl = ctx.env.length;
			const witness = NF.Constructors.Rigid(lvl);
			const bodyA = yield* NF.apply(a.binder, a.closure, witness);
			const bodyB = yield* NF.apply(b.binder, b.closure, witness);

			return yield* subtype(bodyA, bodyB);
		})
		.with([NF.Patterns.Schema, NF.Patterns.Sigma], function* ([schema, sig]) {
			const body = yield* NF.apply(sig.binder, sig.closure, NF.Constructors.Row(schema.arg.row));
			return yield* subtype(schema, body);
		})
		.with([NF.Patterns.Sigma, NF.Patterns.Schema], function* ([sig, schema]) {
			const body = yield* NF.apply(sig.binder, sig.closure, NF.Constructors.Row(schema.arg.row));
			return yield* subtype(body, schema);
		})
		.with([NF.Patterns.Schema, NF.Patterns.SigmaV2], function* ([schema, sig]) {
			const body = yield* NF.apply(sig.binder, sig.closure, schema.arg);
			return yield* subtype(schema, body);
		})
		.with([NF.Patterns.SigmaV2, NF.Patterns.Schema], function* ([sig, schema]) {
			const body = yield* NF.apply(sig.binder, sig.closure, schema.arg);
			return yield* subtype(body, schema);
		})
		.with([NF.Patterns.Schema, NF.Patterns.Schema], function* ([{ arg: a }, { arg: b }]) {
			return yield* contains(b.row, a.row);
		})
		.with([NF.Patterns.Variant, NF.Patterns.Variant], function* ([{ arg: a }, { arg: b }]) {
			return yield* contains(b.row, a.row);
		})
		.with([NF.Patterns.Mu, NF.Patterns.Mu], function* ([mu1, mu2]) {
			const arg = yield* subtype(mu1.binder.annotation, mu2.binder.annotation);
			const body1 = yield* NF.apply(mu1.binder, mu1.closure, NF.Constructors.Rigid(ctx.env.length));
			const body2 = yield* NF.apply(mu2.binder, mu2.closure, NF.Constructors.Rigid(ctx.env.length));
			const body = yield* scope(yield* supply.freshFrom(mu2.binder.variable), mu2.binder, mu2.binder.annotation, subtype(body1, body2));
			return VC.and(arg, body);
		})
		.with([NF.Patterns.Recursive, NF.Patterns.Recursive], function* ([left, right]) {
			const vc1 = yield* subtype(left.func, right.func);
			const vc2 = yield* subtype(left.arg, right.arg);
			return VC.and(vc1, vc2);
		})
		.with([NF.Patterns.Psi, NF.Patterns.Psi], [NF.Patterns.Pi, NF.Patterns.Pi], [NF.Patterns.Lambda, NF.Patterns.Lambda], function* ([at, bt]) {
			const annotationA = wrapPsiRequirement(at.binder);
			const annotationB = wrapPsiRequirement(bt.binder);
			const vcArg = yield* subtype(annotationB, annotationA);
			const lvl = ctx.env.length;
			const anf = yield* NF.apply(at.binder, at.closure, NF.Constructors.Rigid(lvl));
			const bnf = yield* NF.apply(bt.binder, bt.closure, NF.Constructors.Rigid(lvl));
			const name = yield* supply.freshFrom(bt.binder.variable);
			const body = scope(name, bt.binder, annotationB, subtype(anf, bnf));

			if (!(yield* isFirstOrder(annotationB))) {
				const vcBody = yield* body;
				yield* obligations.record("subtype.pi.nonrefinable", vcBody.vc, {
					type: `${display(() => NF.display(at))} <: ${display(() => NF.display(bt))}`,
					description: `Function result must be subtype (non-refinable parameter ${bt.binder.variable})`,
				});
				return VC.and(vcArg, vcBody);
			}

			const sort = yield* mkSort(annotationB);

			const modalities = yield* extractModalities(annotationB, ctx);
			const applied = yield* NF.reduce(modalities.liquid, NF.Constructors.Rigid(lvl), "Explicit");
			const phiX = yield* scope(name, bt.binder, annotationB, formula(applied));

			const entry: Hypothesis = { binding: { tag: "Witness", binder: { name, sort } }, premise: phiX };
			const guarded = yield* VC.bind([entry], body);
			yield* obligations.record("subtype.pi.body", guarded.vc, {
				type: `${display(() => NF.display(at))} <: ${display(() => NF.display(bt))}`,
				description: `Function result must be subtype under parameter ${bt.binder.variable} assumption`,
			});
			yield* obligations.record("subtype.pi.param", vcArg.vc, {
				type: `${display(() => NF.display(annotationB))} <: ${display(() => NF.display(annotationA))}`,
				description: "Function parameter types (contravariant)",
			});
			return VC.and(vcArg, guarded);
		})

		.with([{ type: "Existential" }, P._], function* ([sig, ty]) {
			const name = yield* supply.freshFrom(sig.variable);
			const entries = yield* bindings({ witness: name }, sig.annotation);
			return yield* VC.bind(entries, scope(name, { type: "Pi", variable: sig.variable }, sig.annotation, subtype(sig.body.value, ty)));
		})
		.with([P._, { type: "Existential" }], function* ([ty, sig]) {
			return yield* scope(yield* supply.freshFrom(sig.variable), { type: "Pi", variable: sig.variable }, sig.annotation, subtype(ty, sig.body.value));
		})

		.with([{ type: "Modal" }, { type: "Modal" }], function* ([at, bt]) {
			const baseVc = yield* subtype(at.value, bt.value);

			const pAt = at.modalities.liquid;
			const pBt = bt.modalities.liquid;
			const value = NF.Constructors.Rigid(ctx.env.length);

			const sort = yield* mkSort(at.value);
			const name = yield* match(pAt)
				.with(NF.Patterns.Lambda, ({ binder }) => supply.freshFrom(binder.variable))
				.otherwise(() => supply.fresh());
			const [phiAt, phiBt] = yield* scope(
				name,
				{ type: "Pi", variable: name },
				at.value,
				(function* (): Verification<[IVL.Formula, IVL.Formula]> {
					const appliedAt = yield* NF.reduce(pAt, value, "Explicit");
					const appliedBt = yield* NF.reduce(pBt, value, "Explicit");
					return [yield* formula(appliedAt), yield* formula(appliedBt)];
				})(),
			);
			const entry: Hypothesis = { binding: { tag: "Witness", binder: { name, sort } }, premise: phiAt };
			const required = yield* VC.bind([entry], VC.require(phiBt));
			return VC.and(baseVc, required);
		})
		.with([{ type: "Modal" }, P._], function* ([at, bt]) {
			return yield* subtype(at, NF.Constructors.Modal(bt, { quantity: Q.Zero, liquid: Liquid.Predicate.NeutralNF(bt, noCapture(ctx)) }));
		})
		.with([P._, { type: "Modal" }], function* ([at, bt]) {
			return yield* subtype(NF.Constructors.Modal(at, { quantity: Q.Many, liquid: Liquid.Predicate.NeutralNF(at, noCapture(ctx)) }), bt);
		})

		.with([NF.Patterns.Mu, P._], function* ([mu, ty]) {
			const unfolded = yield* NF.apply(mu.binder, mu.closure, mu);
			return yield* subtype(unfolded, ty);
		})
		.with([P._, NF.Patterns.Mu], function* ([ty, mu]) {
			const unfolded = yield* NF.apply(mu.binder, mu.closure, mu);
			return yield* subtype(ty, unfolded);
		})
		.with([NF.Patterns.App, NF.Patterns.App], function* ([left, right]) {
			if ([left.func, right.func, left.arg, right.arg].some(NF.isFlex)) {
				const vc1 = yield* subtype(left.func, right.func);
				const vc2 = yield* subtype(left.arg, right.arg);
				return VC.and(vc1, vc2);
			}

			const unfoldedL = yield* NF.unfoldMu(left);
			const unfoldedR = yield* NF.unfoldMu(right);

			if (unfoldedL === undefined && unfoldedR === undefined) {
				const vc1 = yield* subtype(left.func, right.func);
				const vc2 = yield* subtype(left.arg, right.arg);
				return VC.and(vc1, vc2);
			}

			return yield* subtype(unfoldedL ?? left, unfoldedR ?? right);
		})

		.with([NF.Patterns.Flex, P._], function* ([meta, t]) {
			const ty = Metas.solution(registry, meta.variable.val);
			if (!ty) {
				throw new Error("Unbound meta variable in subtype");
			}
			return yield* subtype(ty, t);
		})
		.with([P._, NF.Patterns.Flex], function* ([t, meta]) {
			const ty = Metas.solution(registry, meta.variable.val);
			if (!ty) {
				throw new Error("Unbound meta variable in subtype");
			}
			return yield* subtype(t, ty);
		})

		.with([NF.Patterns.Rigid, P._], function* ([{ variable }, bt]) {
			const entry = ctx.env[EB.lvl2idx(ctx, variable.lvl)];
			if (!entry) {
				throw new Error("Unbound variable in subtype");
			}
			return yield* subtype(entry.nf, bt);
		})
		.with([P._, NF.Patterns.Rigid], function* ([at, { variable }]) {
			const entry = ctx.env[EB.lvl2idx(ctx, variable.lvl)];
			if (!entry) {
				throw new Error("Unbound variable in subtype");
			}
			return yield* subtype(at, entry.nf);
		})

		.with([P._, NF.Patterns.App], function* ([ty, folded]) {
			const unfolded = yield* NF.unfoldMu(folded);
			if (unfolded === undefined) {
				return yield* unsupported(ty, folded);
			}
			return yield* subtype(ty, unfolded);
		})
		.with([NF.Patterns.App, P._], function* ([folded, ty]) {
			const unfolded = yield* NF.unfoldMu(folded);
			if (unfolded === undefined) {
				return yield* unsupported(folded, ty);
			}
			return yield* subtype(unfolded, ty);
		})
		.otherwise(([a, b]) => unsupported(a, b));
};

const contains = function* (a: NF.Row, b: NF.Row): Verification<VerificationArtefacts> {
	const onVal = function* (v: NF.Value, lbl: string, conj: Verification<VerificationArtefacts>): Verification<VerificationArtefacts> {
		const field = Row.lookup(a, lbl);
		if (!field) {
			return yield* fail({ type: "MissingLabel", label: lbl, row: a });
		}
		const accumulated = yield* conj;
		const vc = yield* subtype(v, field);
		return VC.and(accumulated, vc);
	};
	return yield* withRowLabels(
		a,
		withRowLabels(
			b,
			Row.fold(
				b,
				onVal,
				(_rv, acc) => acc,
				(function* () {
					return VC.trivial;
				})(),
			),
		),
	);
};
