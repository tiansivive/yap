import assert from "assert";
import { isMatching, match, P } from "ts-pattern";

import * as Eff from "@yap/utils/effects";
import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Metas from "@yap/elaboration/shared/metas";
import * as Row from "@yap/shared/rows";
import * as Q from "@yap/shared/modalities/multiplicity";
import * as E from "fp-ts/Either";

import type { Hypothesis } from "../solver/ivl/context";
import type { VerificationArtefacts } from "./types";
import { reader, fail, logger, obligations, supply, VC, type Verification } from "./effects";
import { collectSigmaBindings, noCapture } from "./utils/context";
import { wrapPsiRequirement, extractModalities, meet, propagate } from "./utils/refinements";
import { synth } from "./synth";
import { subtype } from "./subtype";
import { mkSort, formula, bindings, scope } from "./logic/translate";

export const check = function* (tm: EB.Term, ty: NF.Value): Verification<VerificationArtefacts> {
	yield* logger.enter();
	const ctx = yield* reader.ask();
	const registry = yield* Metas.registry.get();
	const p = NF.probe(ctx, registry);

	yield* logger.log(
		"Checking",
		p(() => EB.Display.Term(tm)),
		"Against:",
		p(() => NF.display(ty)),
		"Env:",
		EB.Display.Env(ctx.env),
	);

	const viewed = yield* NF.view(ty);
	const result = yield* match(viewed)
		.with(NF.View.Sealed(), function* ({ value: type }) {
			return yield* match([tm, type])
				.with([{ type: "Modal" }, NF.Patterns.Type], function* ([term, type]) {
					return yield* check(term.term, type);
				})
				.with([EB.CtorPatterns.Mu, P._], function* ([term, type]) {
					return yield* scope(yield* supply.freshFrom(term.binding.variable), { type: "Mu", variable: term.binding.variable }, type, check(term.body, type));
				})
				.with(
					[P._, NF.Patterns.App],
					([, type]) => p(() => NF.unfoldMu(type)) !== undefined,
					function* ([term, type]) {
						const unfolded = yield* NF.unfoldMu(type);
						assert(unfolded !== undefined);
						return yield* check(term, unfolded);
					},
				)
				.with([EB.CtorPatterns.Psi, NF.Patterns.Psi], [{ type: "Abs" }, NF.Patterns.Pi], function* ([term, type]) {
					const annotation = yield* propagate(wrapPsiRequirement(type.binder));
					const name = yield* supply.freshFrom(term.binding.variable);
					return yield* scope(
						name,
						term.binding,
						annotation,
						(function* () {
							const extended = yield* reader.ask();
							const tyBody = yield* NF.apply(type.binder, type.closure, NF.Constructors.Rigid(ctx.env.length));
							const body = check(term.body, tyBody);
							if (isMatching(NF.View.Sealed({ type: "Abs" }), yield* NF.view(annotation))) {
								return yield* body;
							}

							const modalities = yield* extractModalities(annotation, extended);
							const sort = yield* mkSort(annotation);
							const applied = yield* NF.reduce(modalities.liquid, NF.Constructors.Rigid(ctx.env.length), "Explicit");
							const phi = yield* formula(applied);
							const entry: Hypothesis = { binding: { tag: "Local", binder: { name, sort }, level: ctx.env.length }, premise: phi };
							const quantified = yield* VC.bind([entry], body);
							yield* obligations.record("check.abs.quantification", quantified.vc, {
								type: p(() => NF.display(type)),
								description: `Function term must satisfy body's postcondition under the precondition on ${term.binding.variable}`,
							});

							return { vc: quantified.vc, requirements: quantified.requirements };
						})(),
					);
				})
				.with([EB.CtorPatterns.Array, NF.Patterns.Indexed], function* ([_term, type]) {
					yield* obligations.record("check.array", VC.trivial.vc, {
						type: p(() => NF.display(type)),
						description: `Array term checked against indexed type`,
					});
					return VC.trivial;
				})
				.with([EB.CtorPatterns.Nu, NF.Patterns.Schema], function* ([term, type]) {
					// TODO: lazy records, once some syntax can build one
					assert(term.binding.mode === "strict", "Verification supports strict records only");
					return yield* reader.local(c => EB.open(term.binding, c), check(term.body, type));
				})
				.with([EB.CtorPatterns.Struct, NF.Patterns.Sigma], function* ([term, type]) {
					const evaluated = yield* NF.evaluate(term);
					const innerViewed = yield* NF.view(evaluated);
					const schema = yield* match(innerViewed)
						.with(NF.View.Sealed(NF.Patterns.Struct), function* ({ value }) {
							return yield* NF.apply(type.binder, type.closure, NF.Constructors.Row(value.arg.row));
						})
						.otherwise(function* () {
							throw new Error("Expected struct to evaluate to a sealed struct");
						});
					return yield* check(term, schema);
				})
				.with([P.union(EB.CtorPatterns.Struct, EB.CtorPatterns.Nu), NF.Patterns.SigmaV2], function* ([term, type]) {
					const evaluated = yield* NF.evaluate(term);
					const innerViewed = yield* NF.view(evaluated);
					return yield* match(innerViewed)
						.with(NF.View.Sealed(NF.Patterns.Struct), function* ({ value }) {
							const schema = yield* NF.apply(type.binder, type.closure, NF.Constructors.Row(value.arg.row));
							return yield* match(yield* NF.rowOf(schema))
								.with(P.nonNullable, () => check(term, schema))
								.otherwise(function* () {
									throw new Error("SigmaV2 closure expected a Schema body");
								});
						})
						.otherwise(function* () {
							throw new Error("Expected struct to evaluate to a sealed struct");
						});
				})
				.with([EB.CtorPatterns.Tagged, NF.Patterns.Variant], function* ([term, type]) {
					const value = EB.TaggedTerm.extract(term.arg.row);
					assert(value, "Tagged pattern expected __tag atom and payload fields");

					const label = value.label;
					const arm = Row.lookup(type.arg.row, label);

					if (!arm) {
						return yield* fail({ type: "MissingLabel", label, row: type.arg.row });
					}

					return yield* check(value.payload, arm);
				})
				.with([EB.CtorPatterns.Struct, NF.Patterns.Schema], function* ([term, type]) {
					const traverse = function* (r1: EB.Row, r2: NF.Row): Verification<VerificationArtefacts> {
						return yield* match<readonly [EB.Row, NF.Row], Verification<VerificationArtefacts>>([r1, r2])
							.with([Row.Patterns.Empty, Row.Patterns.Empty], [Row.Patterns.Empty, Row.Patterns.Tail], function* () {
								return VC.trivial;
							})
							.with(
								[Row.Patterns.NonEmpty, Row.Patterns.NonEmpty],
								function* ([
									{
										entries: [{ label, value }, ...remaining],
									},
								]) {
									const rewritten = Row.rewrite(r2, label);
									if (E.isLeft(rewritten)) {
										return yield* fail({ type: "MissingLabel", label, row: r2 });
									}
									const artefacts = yield* check(value, rewritten.right.value);
									const rest = yield* traverse(Row.Constructors.Row(remaining, r1.tail), rewritten.right.rest);
									return VC.and(artefacts, rest);
								},
							)
							.otherwise(function* () {
								return yield* fail({ type: "Impossible", message: "Schema verification: incompatible rows" });
							});
					};

					const evaluated = yield* NF.evaluate(term);
					const innerViewed = yield* NF.view(evaluated);
					return yield* match(innerViewed)
						.with(NF.View.Sealed(NF.Patterns.Struct), function* ({ value: struct }) {
							const bindings = yield* collectSigmaBindings(struct.arg.row, type.arg.row);
							return yield* reader.local(
								c => ({
									...c,
									labels: { ...c.labels, ...bindings.labels },
									sigma: { ...c.sigma, ...bindings.sigma },
								}),
								traverse(term.arg.row, type.arg.row),
							);
						})
						.otherwise(function* () {
							throw new Error("Schema verification: expected struct term");
						});
				})
				.with([EB.CtorPatterns.Match, P._], function* ([term, _type]) {
					return yield* matches(term, type);
				})
				.otherwise(function* ([term, type]) {
					return yield* fallback(term, type);
				});
		})
		.otherwise(function* ({ value: type }) {
			return yield* match(tm)
				.with(EB.CtorPatterns.Mu, function* (term) {
					return yield* scope(yield* supply.freshFrom(term.binding.variable), { type: "Mu", variable: term.binding.variable }, type, check(term.body, type));
				})
				.with(EB.CtorPatterns.Match, function* (term) {
					return yield* matches(term, type);
				})
				.otherwise(function* (term) {
					return yield* fallback(term, type);
				});
		});

	yield* logger.exit();
	return result;

	function* fallback(term: EB.Term, type: NF.Value): Verification<VerificationArtefacts> {
		const inferred = yield* synth(term);
		const checked = yield* subtype(inferred.ty, type);
		return { ...VC.and(inferred, checked), nf: inferred.ty };
	}

	function* matches(term: EB.Term & { type: "Match" }, type: NF.Value): Verification<VerificationArtefacts> {
		const { alternatives, scrutinee } = term;

		yield* logger.log("-------------------------------------------");
		yield* logger.log("Match: Scrutinee");
		yield* logger.log("-------------------------------------------");

		const subject = yield* synth(scrutinee);

		yield* logger.log("-------------------------------------------");
		yield* logger.log("Match: Alternatives");
		yield* logger.log("-------------------------------------------");

		const checkAlt = function* (alt: EB.Alternative): Verification<VerificationArtefacts> {
			const altCtx = yield* reader.ask();
			const altRegistry = yield* Metas.registry.get();
			const altP = NF.probe(altCtx, altRegistry);
			const { pattern, term: branch, binders } = alt;

			yield* logger.log(
				"Checking alternative:",
				EB.Display.Pattern(pattern),
				"=>",
				altP(() => EB.Display.Term(branch)),
			);

			const patternTy = yield* synthPattern(pattern, subject.ty);
			const met = yield* meet(subject.ty, patternTy);

			yield* logger.log(
				"Met type:",
				altP(() => NF.display(met)),
			);

			const telescope = function* (remaining: typeof binders): Verification<VerificationArtefacts> {
				return yield* match(remaining)
					.with([], function* () {
						return yield* check(branch, type);
					})
					.otherwise(function* ([[variable, binderTy], ...rest]) {
						const name = yield* supply.freshFrom(variable);
						const entries = yield* bindings({ local: name }, binderTy);
						return yield* VC.bind(entries, scope(name, { type: "Lambda", variable }, binderTy, telescope(rest)));
					});
			};

			const matched = yield* bindings({ witness: yield* supply.freshNum() }, met);
			return yield* VC.bind(matched, telescope(binders));
		};

		const alts = yield* Eff.traverse(alternatives, checkAlt);
		return VC.and(subject, ...alts);
	}
};

const synthPattern = function* (pattern: EB.Pattern, scrutineeTy: NF.Value): Verification<NF.Value> {
	const ctx = yield* reader.ask();
	return yield* match(pattern)
		.with({ type: "Lit" }, function* (pat) {
			const ann = match(pat.value)
				.with({ type: "Atom" }, l => EB.Constructors.Lit(l))
				.with({ type: "Num" }, () => EB.Constructors.Lit({ type: "Atom", value: "Num" }))
				.with({ type: "String" }, () => EB.Constructors.Lit({ type: "Atom", value: "String" }))
				.with({ type: "Bool" }, () => EB.Constructors.Lit({ type: "Atom", value: "Bool" }))
				.with({ type: "unit" }, () => EB.Constructors.Lit({ type: "Atom", value: "Unit" }))
				.exhaustive();
			const nf = yield* NF.evaluate(ann);
			const bound = EB.Constructors.Var({ type: "Bound", index: 0 });
			const litTerm = EB.Constructors.Lit(pat.value);
			const closure = NF.Constructors.Closure(noCapture(ctx), EB.DSL.eq(bound, litTerm));
			const freshName = yield* supply.fresh();
			const modalities = {
				quantity: Q.Many,
				liquid: NF.Constructors.Lambda(freshName, "Explicit", closure, nf),
			};
			return NF.Constructors.Modal(nf, modalities);
		})
		.otherwise(() => Eff.of(scrutineeTy));
};
