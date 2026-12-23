/* eslint-disable no-restricted-syntax, no-restricted-properties, @typescript-eslint/consistent-type-assertions --
 * NbE: the machine (./machine) instantiated at a scope of environment and mode, terms as control,
 * and values as results. The driver loop below is the intentional CEK core, and it restores the row
 * the machine erased when it stored a continuation.
 */
import { isMatching, match, P } from "ts-pattern";

import * as Eff from "@yap/utils/effects";

import * as EB from "@yap/elaboration";
import * as Metas from "@yap/elaboration/shared/metas";
import * as NF from "./syntax/term";
import * as DSL from "./syntax/dsl";
import { display } from "./syntax/pretty";

import * as Stack from "./machine/actions";
import type { Blame, Mark } from "./machine/frames";
import { Do, group, result, scope, step, type Evaluation, type Machine, type Scope, type Handling } from "./effects";
import * as Quoting from "./quoting";
import * as NbE from "./nbe";

import _ from "lodash";

import * as E from "fp-ts/lib/Either";
import * as R from "@yap/shared/rows";
import { Option } from "fp-ts/lib/Option";
import * as O from "fp-ts/lib/Option";
import * as A from "fp-ts/lib/Array";
import * as Modal from "@yap/verification/modalities/shared";
import { Elimination, runtime } from "@yap/shared/implicitness";
import { update } from "@yap/utils";
import assert from "assert";

import * as Lit from "@yap/shared/literals";
import * as Q from "@yap/shared/modalities/multiplicity";

/** Crash messages are plain expressions: a boundary run over snapshots, like any other boundary. */
const shown = (ctx: EB.Context, program: () => ReturnType<typeof display>): string => Eff.run(program, [NbE.Env.handlers(ctx), Metas.registry.handlers({})])[0];

const traceMatch = (ctx: EB.Context, nf: NF.Value, alts: EB.Alternative[]) => {
	if (process.env.YAP_TRACE_MATCH !== "1") {
		return;
	}

	console.error("\n[YAP_TRACE_MATCH] alternatives:", alts.length);
	console.error(
		"[YAP_TRACE_MATCH] scrutinee:",
		shown(ctx, () => display(nf)),
	);
	try {
		console.error(
			"[YAP_TRACE_MATCH] raw:",
			JSON.stringify(nf, (_key, value: unknown) => (typeof value === "function" ? "[Function]" : value), 2),
		);
	} catch (error) {
		console.error("[YAP_TRACE_MATCH] raw: <unprintable>", error);
	}
};

export type EvalOptions = {
	/** fuel cap: maximum number of evaluation steps before throwing an error. Default is `options.maxSteps`. */
	maxSteps?: number;
};

/**
 * A marked drive: schedule the work, run it to exhaustion, take its single result.
 * Reading a value out of the machine costs a level of host recursion, so this is a
 * boundary operation — the evaluation path schedules instead, and `schedule` is the
 * canonical form every operation here is written in.
 */
export function* drive<A>(work: Evaluation<Machine<A>>, blame: Blame): Evaluation<A> {
	const mark = yield* Stack.begin(blame);
	yield* work;
	yield* trampoline(mark);

	return yield* Stack.finish<A>(mark);
}

/** Runs a drive's frames to exhaustion. Fuel is the machine's, so the cap is enforced where it is counted. */
function* trampoline(mark: Mark): Evaluation<void> {
	while (true) {
		const frame = yield* Stack.next<Scope, EB.Term>(mark);

		if (!frame) {
			break;
		}

		/* Each frame restores the readers captured when its work was scheduled. */
		yield* match(frame)
			.with({ type: "Control" }, ({ scope: { env, mode, residualScope }, control }) =>
				NbE.local({ env: _ => env, mode: _ => mode, residualScope: _ => residualScope }, evaluateTerm(control)),
			)
			.with({ type: "Cont" }, ({ scope: { env, mode, residualScope }, k, operands }) =>
				NbE.local({ env: _ => env, mode: _ => mode, residualScope: _ => residualScope }, k(operands) as Evaluation<unknown>),
			)
			.exhaustive();
	}
}

function* evaluateTerm(term: EB.Term): Evaluation<Machine<NF.Value>> {
	const ctx = yield* NbE.Env.ask();
	const { noInlineBindings, noReduceEliminations } = yield* NbE.Mode.ask();

	return yield* match(term)
		.with({ type: "Lit" }, function* ({ value }) {
			return yield* result(NF.Constructors.Lit(value));
		})
		/* A `$label` reads its field from the frame it resolved to, the way a free variable reads its import. */
		.with(EB.CtorPatterns.Vars.NuLabel, function* ({ variable }) {
			const frame = ctx.local[variable.index];
			const term = frame && !noReduceEliminations ? R.lookup(frame.terms, variable.name) : undefined;

			return yield* match([term, variable.meta])
				.with([P.nonNullable, P._], ([term]) => NbE.Env.local(_ => EB.enter(frame), schedule.eval(term)))
				.with([undefined, P.nonNullable], ([, meta]) => schedule.eval(EB.Constructors.Var(meta)))
				.otherwise(() => result(NF.Constructors.NuLabel(variable.name, ctx.local.length - 1 - variable.index, variable.annotation)));
		})
		.with(EB.CtorPatterns.Vars.DepLabel, function* ({ variable }) {
			const lvl = ctx.env.length - 1 - variable.index;
			const symbolic = NF.Constructors.DepLabel(variable.name, lvl, variable.annotation);
			const base = ctx.env[variable.index]?.nf;

			if (!base) {
				return yield* result(symbolic);
			}

			return yield* Do.let("known", () => schedule.view(base)).in(function* ({ known }) {
				const uninstantiated = match(known)
					.with({ kind: "Symbolic", value: NF.Patterns.Rigid }, ({ value }) => value.variable.lvl === lvl)
					.otherwise(() => false);

				if (uninstantiated || noReduceEliminations) {
					return yield* result(symbolic);
				}

				return yield* Do.let("projected", () => project(base, variable.name)).in(({ projected }) =>
					result(
						match(projected)
							.with({ tag: "found" }, ({ value }) => value)
							.otherwise(() => NF.Constructors.StuckProj(base, variable.name)),
					),
				);
			});
		})
		.with({ type: "Var", variable: { type: "Label" } }, function* ({ variable }) {
			const sig = ctx.sigma[variable.name];
			if (sig) {
				return yield* result(sig.value);
			}

			const rec = ctx.record[variable.name];
			if (rec?.value) {
				return yield* result(rec.value);
			}
			if (rec?.term) {
				return yield* schedule.eval(rec.term);
			}

			throw new Error("Unbound label: " + variable.name);
		})
		.with(
			{ type: "Var", variable: { type: "Free" } },
			_ => noInlineBindings,
			function* ({ variable }) {
				return yield* result(NF.Constructors.Neutral("Sealed", NF.Constructors.Var(variable)));
			},
		)
		.with({ type: "Var", variable: { type: "Free" } }, function* ({ variable }) {
			const val = ctx.imports[variable.name];

			if (!val) {
				throw new Error("Unbound free variable: " + variable.name);
			}

			// For recursive functions, we need to tie the knot
			const binder: EB.Binder = { type: "Let", variable: variable.name };
			const lvl = ctx.env.length;

			const entry: EB.Context["env"][number] = {
				nf: NF.Constructors.Var({ type: "Bound", lvl }),
				type: [binder, "source", val[1]],
				name: binder,
			};

			const xtended = { ...ctx, env: [entry, ...ctx.env] };

			// Tie the knot: the entry sees the value it evaluates to
			return yield* Do.let("nf", () => NbE.Env.local(_ => xtended, schedule.eval(val[0]))).in(function* ({ nf }) {
				entry.nf = nf;

				return yield* match(val[0])
					/* A primitive is defined as the atom of its own name: both faces would be the same symbol. */
					.with(
						{ type: "Lit", value: { type: "Atom" } },
						({ value }) => value.value === variable.name,
						() => result(nf),
					)
					.otherwise(() => result(NF.Constructors.Glued(NF.Constructors.Var(variable), nf)));
			});
		})
		.with({ type: "Var", variable: { type: "Meta" } }, function* ({ variable }) {
			const registry = yield* Metas.registry.get();
			const solution = Metas.solution(registry, variable.val);

			if (!solution) {
				return yield* result(NF.Constructors.Neutral("Symbolic", NF.Constructors.Var(variable)));
			}

			// Force re-evaluation of the solution
			return yield* Do.let("quoted", () => schedule.quote(ctx.env.length, solution)).in(({ quoted }) => schedule.eval(quoted));
		})
		.with(
			{ type: "Var", variable: { type: "Bound" } },
			_ => noInlineBindings,
			function* ({ variable }) {
				const lvl = ctx.env.length - 1 - variable.index;
				return yield* result(NF.Constructors.Neutral("Sealed", NF.Constructors.Var({ type: "Bound", lvl })));
			},
		)
		.with({ type: "Var", variable: { type: "Bound" } }, function* ({ variable }) {
			const entry = ctx.env[variable.index];

			return yield* match(entry.type[0])
				.with({ type: "Mu" }, function* () {
					return yield* result(NF.Constructors.Neutral("Sealed", entry.nf));
				})
				.otherwise(function* () {
					return yield* result(entry.nf);
				});
		})
		.with({ type: "Var", variable: { type: "Foreign" } }, function* ({ variable }) {
			const val = ctx.ffi[variable.name];

			if (!val) {
				return yield* result(NF.Constructors.Neutral("Sealed", NF.Constructors.Var(variable)));
			}

			return yield* result(saturate(NF.Constructors.External(variable.name, val)));
		})
		.with({ type: "Abs", binding: { type: "Lambda" } }, function* ({ body, binding }) {
			// Evaluate annotation, then construct Lambda
			return yield* Do.let("ann", () => schedule.eval(binding.annotation)).in(({ ann }) =>
				result(NF.Constructors.Lambda(binding.variable, binding.icit, NF.Constructors.Closure(ctx, body), ann)),
			);
		})
		.with({ type: "Abs", binding: { type: "Pi" } }, function* ({ body, binding }) {
			// Evaluate annotation, then construct Pi
			return yield* Do.let("ann", () => schedule.eval(binding.annotation)).in(({ ann }) =>
				result(NF.Constructors.Pi(binding.variable, binding.icit, ann, NF.Constructors.Closure(ctx, body))),
			);
		})
		.with(EB.CtorPatterns.Psi, ({ binding, body }) =>
			Do.let("requirement", () => (binding.requirement ? schedule.eval(binding.requirement) : result(undefined))).in(({ requirement }) =>
				result(NF.Constructors.Psi(binding.variable, requirement, NF.Constructors.Closure(ctx, body))),
			),
		)
		.with(EB.CtorPatterns.Phi, ({ binding, body }) =>
			Do.let("annotation", () => schedule.eval(binding.annotation)).in(({ annotation }) =>
				result(NF.Constructors.Phi(binding.variable, annotation, NF.Constructors.Closure(ctx, body))),
			),
		)
		.with({ type: "Abs", binding: { type: "Sigma" } }, function* ({ body, binding }) {
			assert(binding.annotation.type === "Row", "Sigma binder annotation must be a Row");
			const annotation = binding.annotation.row;

			const sigma = annotation.entries.reduce<EB.Context["sigma"]>((sig, { label }) => {
				if (sig[label]) {
					return sig;
				}
				const v = NF.Constructors.Var({ type: "Label", name: label });
				return { ...sig, [label]: { value: NF.Constructors.Neutral("Symbolic", v) } };
			}, ctx.sigma);

			const xtended = { ...ctx, sigma };

			// Evaluate row then construct Sigma
			return yield* Do.let("ann", () => NbE.Env.local(_ => xtended, evalRowPush(annotation))).in(({ ann }) =>
				result(NF.Constructors.Sigma(binding.variable, ann, NF.Constructors.Closure(ctx, body))),
			);
		})
		.with(EB.CtorPatterns.SigmaV2, function* ({ body, binding }) {
			return yield* Do.let("ann", () => schedule.eval(binding.annotation)).in(({ ann }) =>
				result(NF.Constructors.SigmaV2(binding.variable, ann, NF.Constructors.Closure(ctx, body))),
			);
		})
		.with(EB.CtorPatterns.Nu, ({ body, binding }) =>
			match(binding.mode)
				.with("strict", () => NbE.Env.local(_ => EB.open(binding, ctx), schedule.eval(body)))
				.with("lazy", () =>
					Do.let("annotation", () => NbE.Env.local(_ => EB.open(binding, ctx), schedule.eval(binding.annotation))).in(({ annotation }) =>
						result(NF.Constructors.Nu({ ...binding, annotation }, NF.Constructors.Closure(ctx, body))),
					),
				)
				.exhaustive(),
		)
		.with({ type: "Abs", binding: { type: "Mu" } }, function* (mu) {
			// Evaluate annotation, then construct Mu
			return yield* Do.let("ann", () => schedule.eval(mu.binding.annotation)).in(({ ann }) =>
				result(NF.Constructors.Mu(mu.binding.variable, mu.binding.source, ann, NF.Constructors.Closure(ctx, mu.body))),
			);
		})
		.with({ type: "App" }, ({ func, arg, icit }) => {
			// The argument keeps its lexical environment inside any results retained by the function.
			const apply = function* (fn: NF.Value): Evaluation<Machine<NF.Value>> {
				if (fn.type === "Existential") {
					return yield* schedule.continue(fn, apply(fn.body.value));
				}
				// :FIXME: Observe pending functions through Modal wrappers so an argument handler preserves the earlier computation.
				return yield* Do.let("known", () => schedule.view(fn))
					.bind("argument", function* ({ known }) {
						/*
						 * :QUESTION:TODO: Investigate eagerly handling argument effects while retaining the earlier function computation
						 * in an existential, accounting for shallow delimiters consumed by that earlier computation.
						 */
						if (known.kind === "Blocked" || known.value.type === "Existential") {
							yield* Stack.enter(yield* scope());
						}
						return yield* NbE.Env.local(_ => ctx, schedule.eval(arg));
					})
					.in(({ argument }) => schedule.reduce(fn, argument, icit));
			};
			return Do.let("func", () => schedule.eval(func)).in(({ func }) => apply(func));
		})
		.with({ type: "Row" }, function* ({ row }) {
			const record = row.entries.reduce<EB.Context["record"]>((rec, { label, value: term }) => {
				if (rec[label]) {
					return rec;
				}
				return { ...rec, [label]: { term } };
			}, ctx.record);

			const xtended = { ...ctx, record };

			/* The row builds its own value; this only re-binds the scope the fields are evaluated in. */
			return yield* NbE.Env.local(_ => xtended, evalRowPush(row));
		})
		.with(
			{ type: "Match" },
			() => noReduceEliminations,
			function* (v: EB.Term & { type: "Match" }) {
				return yield* Do.let("scrutinee", () => schedule.eval(v.scrutinee)).in(({ scrutinee }) =>
					result(NF.Constructors.StuckMatch(NF.Constructors.Closure(ctx, v), scrutinee)),
				);
			},
		)
		.with({ type: "Match" }, function* (v) {
			return yield* Do.let("scrutinee", () => schedule.eval(v.scrutinee)).in(({ scrutinee }) =>
				schedule.matching(scrutinee, v.alternatives, NF.Constructors.StuckMatch(NF.Constructors.Closure(ctx, v), scrutinee)),
			);
		})
		.with(
			{ type: "Proj" },
			() => noReduceEliminations,
			function* ({ term, label }: EB.Term & { type: "Proj" }) {
				return yield* Do.let("base", () => schedule.eval(term)).in(({ base }) => result(NF.Constructors.StuckProj(base, label)));
			},
		)
		.with({ type: "Proj" }, function* ({ term, label }) {
			return yield* Do.let("base", () => schedule.eval(term)).in(({ base }) => projectValue(base, label));
		})
		.with(
			{ type: "Inj" },
			() => noReduceEliminations,
			function* ({ term, label, value: valueTerm }: EB.Term & { type: "Inj" }) {
				return yield* Do.let("base", () => schedule.eval(term))
					.let("injected", () => schedule.eval(valueTerm))
					.in(({ base, injected }) => result(NF.Constructors.StuckInj(base, label, injected)));
			},
		)
		.with({ type: "Inj" }, function* ({ term, label, value: valueTerm }) {
			return yield* Do.let("base", () => schedule.eval(term))
				.let("injected", () => schedule.eval(valueTerm))
				.in(({ base, injected }) => injectValue(base, label, injected));
		})
		.with({ type: "Modal" }, function* ({ term, modalities }) {
			// Evaluate term and liquid, then wrap in Modal
			return yield* Do.let("nf", () => schedule.eval(term))
				.let("liquid", () => schedule.eval(modalities.liquid))
				.in(function* ({ nf, liquid }) {
					return yield* match(unglue(nf))
						.with(NF.Patterns.Modal, function* ({ modalities: innerModalities, value }) {
							return yield* Do.let("combined", () => schedule.combine(innerModalities, { quantity: modalities.quantity, liquid })).in(({ combined }) =>
								result(NF.Constructors.Modal(value, combined)),
							);
						})
						.otherwise(function* () {
							return yield* result(NF.Constructors.Modal(nf, { quantity: modalities.quantity, liquid }));
						});
				});
		})
		.with({ type: "Block" }, function* ({ statements, return: ret }) {
			// Process statements to extend context, then evaluate return
			return yield* processStatementsAndPush(statements, ret);
		})
		.with({ type: "Reset", handling: P.nonNullable }, function* ({ term, handling }) {
			return yield* Do.let("identity", () => schedule.eval(handling.identity))
				.let("handler", () => schedule.eval(handling.handler))
				.in(function* ({ identity, handler }) {
					const tag = identify(identity);
					if (!tag) {
						throw new Error("Handler installation requires a concrete effect identity");
					}
					if (tag.args.length) {
						throw new Error("Specialized foreign handler installation is pending");
					}
					const handling = { identity, handler };
					yield* Stack.delimit(yield* scope(), handling);
					return yield* Do.let("value", () => schedule.eval(term))
						.bind("known", ({ value }) => schedule.view(value))
						.in(function* ({ value, known }) {
							const active = yield* Stack.find<Scope, EB.Term, Handling>(frame => frame.type === "Delimiter" && frame.handling === handling);
							return yield* result(
								match(known)
									.with(View.Blocked(), { value: NF.Patterns.Existential }, () =>
										active ? NF.Constructors.Neutral("Blocked", NF.Constructors.Reset(value, handling)) : value,
									)
									.otherwise(() => value),
							);
						});
				});
		})
		.with({ type: "Reset" }, function* ({ term }) {
			// Reset establishes a delimiter for continuation capture.
			yield* Stack.delimit<Scope, Handling>(yield* scope());
			return yield* schedule.eval(term);
		})
		.with({ type: "Shift" }, function* ({ body }) {
			// At this point the typing phase has already desugared
			//   shift e
			// into
			//   shift (\k -> e[k])
			// where each `resume v` in `e` became `k v`.
			//
			// Dynamic semantics: capture the continuation up to the nearest
			// Reset-delimiter, package it as a function value, and apply the
			// body-lambda to that continuation.
			return yield* Do.let("h", () => schedule.eval(body)).in(function* ({ h }) {
				const captured = match(yield* Stack.capture<Scope, EB.Term, Handling>())
					.with({ type: "Delimiter" }, ({ captured }) => captured)
					.otherwise(() => {
						throw new Error("Shift without enclosing reset");
					});

				// A continuation closure that, when applied to a value v, replays
				// the captured continuation as if resumed at the shift point.
				const continuation: NF.Closure = {
					type: "Continuation",
					captured,
					ctx: captured.scope.env,
					term: EB.Constructors.Lit(Lit.unit()), // dummy term
				};

				const kVal = NF.Constructors.Lambda("kArg", "Explicit", continuation, NF.Any);

				// Apply the desugared handler `h : (A -> R) -> R` to `kVal`.
				return yield* schedule.reduce(h, kVal, "Explicit");
			});
		})
		.with(EB.CtorPatterns.Bubble, function* ({ meta, ann, values, identity, payload }) {
			return yield* Do.let("identity", () => schedule.eval(identity))
				.let("payload", () => schedule.eval(payload))
				.let("ann", () => schedule.eval(ann))
				.in(({ identity, payload, ann }) => suspend(NF.Constructors.Bubble(meta, ann, values, identity, payload)));
		})
		.with({ type: "Ann" }, function* ({ term }) {
			return yield* schedule.eval(term);
		})
		.otherwise(function* (tm) {
			console.log(
				"Eval: Not implemented yet",
				shown(ctx, () => EB.Display.Term(tm)),
			);
			throw new Error("Not implemented");
		});
}

const Anonymous = { name: "$anonymous" } as const;

const identify = (value: NF.Value, args: NF.Value[] = []): { name: string; args: NF.Value[] } | undefined =>
	match(value)
		.with(NF.Patterns.Glued, ({ unfolded }) => identify(unfolded, args))
		.with({ type: "Neutral", kind: "Sealed" }, ({ value }) => identify(value, args))
		.with({ type: "App" }, ({ func, arg, icit }) => identify(func, runtime(icit) ? [arg, ...args] : args))
		.with({ type: "External" }, external => ({ name: external.name, args: [...NF.External.operands(external), ...args] }))
		.with({ type: "Var", variable: { type: "Foreign" } }, ({ variable }) => ({ name: variable.name, args }))
		.with({ type: "Lit", value: { type: "Atom" } }, ({ value }) => ({ name: value.value, args }))
		.otherwise(() => undefined);

function* suspend(bubble: Extract<NF.Value, { type: "Bubble" }>): Evaluation<Machine<NF.Value>> {
	const { identity, payload, ann: annotation } = bubble;
	const tag = identify(identity);
	const selected =
		tag &&
		(yield* Stack.find<Scope, EB.Term, Handling>(
			frame => frame.type === "Delimiter" && !!frame.handling && identify(frame.handling.identity)?.name === tag.name,
		));
	if (!selected) {
		return yield* result(NF.Constructors.Neutral("Blocked", bubble));
	}
	const stopped = yield* Stack.capture<Scope, EB.Term, Handling>(handling => selected.type === "Delimiter" && handling === selected.handling);
	return yield* match(stopped)
		.with({ type: "Delimiter", handling: P.nonNullable }, function* ({ captured, handling }) {
			const continuation = NF.Constructors.Lambda(
				"$value",
				"Explicit",
				{ type: "Continuation", captured, ctx: captured.scope.env, term: EB.Constructors.Lit(Lit.unit()) },
				annotation,
			);
			const args = match(tag)
				.with(Anonymous, () => [annotation])
				.otherwise(identity => identity?.args ?? []);
			return yield* Do.let("handler", () => specialize(handling.handler, args))
				.bind("applied", ({ handler }) => schedule.reduce(handler, payload, "Explicit"))
				.in(({ applied }) => schedule.reduce(applied, continuation, "Explicit"));
		})
		.otherwise(() => {
			throw new Error("The selected suspension handler must remain available until capture");
		});
}

function* specialize(handler: NF.Value, args: NF.Value[]): Evaluation<Machine<NF.Value>> {
	const [arg, ...rest] = args;
	return arg
		? yield* Do.let("applied", () => schedule.reduce(handler, arg, "Implicit")).in(({ applied }) => specialize(applied, rest))
		: yield* result(handler);
}

/**
 * Process block statements, evaluating let bindings and extending context.
 */
function* processStatementsAndPush(stmts: EB.Statement[], returnTerm: EB.Term): Evaluation<Machine<NF.Value>> {
	if (stmts.length === 0) {
		// No more statements, evaluate the return term
		return yield* schedule.eval(returnTerm);
	}

	const ctx = yield* NbE.Env.ask();
	const [current, ...rest] = stmts;

	return yield* match(current)
		.with({ type: "Let" }, function* ({ variable, annotation, value }) {
			const entry: EB.Context["env"][number] = {
				nf: NF.Constructors.Var({ type: "Bound", lvl: ctx.env.length }),
				type: [{ type: "Let", variable }, "source", annotation],
				name: { type: "Let", variable },
			};
			const extended = { ...ctx, env: [entry, ...ctx.env] };

			return yield* NbE.Env.local(
				_ => extended,
				Do.let("val", () => schedule.eval(value)).in(function* ({ val }) {
					entry.nf = val;
					return yield* processStatementsAndPush(rest, returnTerm);
				}),
			);
		})
		.with({ type: "Expression" }, function* ({ value }) {
			/* The value is discarded; only its effect on the machine matters. */
			return yield* Do.let("discarded", () => schedule.eval(value)).in(() => processStatementsAndPush(rest, returnTerm));
		})
		.with({ type: "Using" }, function* ({ value, annotation }) {
			// no δ-reduction: we don't want to inline the value, just evaluate it and add it to implicits
			return yield* Do.let("nfValue", () => NbE.Mode.local(m => ({ ...m, noInlineBindings: true }), schedule.eval(value))).in(({ nfValue }) => {
				const updated = update(ctx, "implicits", A.append<EB.Context["implicits"][0]>([nfValue, annotation]));

				return NbE.Env.local(_ => updated, processStatementsAndPush(rest, returnTerm));
			});
		})
		.exhaustive();
}

/** A row evaluates its entries in order, then its tail, and is assembled from the results. */
function* evalRowPush(row: EB.Row): Evaluation<Machine<NF.Value>> {
	return yield* group(
		[
			...row.entries.map(
				({ value }) =>
					() =>
						schedule.eval(value),
			),
			() => evalTail(row.tail),
		],
		(results: NF.Value[]) => {
			const tail = results[row.entries.length];
			assert(tail.type === "Row", "A row tail evaluates to a row");

			const fields = R.Constructors.Row<NF.Value, NF.Variable>(row.entries.map(({ label }, i) => ({ label, value: results[i] })));
			return result(NF.Constructors.Row(R.append(fields, tail.row)));
		},
	);
}

/** A tail evaluates to the row it stands for: the empty row, an unsolved tail, or the row its variable is solved or bound to. */
function* evalTail(tail: EB.Variable | undefined): Evaluation<Machine<NF.Value>> {
	return yield* match(tail)
		.with(P.nullish, () => result(NF.Constructors.Row(R.Constructors.Empty())))
		.with({ type: "Meta" }, function* (v) {
			const registry = yield* Metas.registry.get();
			const solved = Metas.solution(registry, v.val);

			if (!solved) {
				return yield* result(NF.Constructors.Row(R.Constructors.Variable(v)));
			}

			const ctx = yield* NbE.Env.ask();

			return yield* match(unglue(solved))
				.with({ type: "Row" }, value => result<NF.Value>(value))
				/*
				 * A solution naming a variable is a reference, not a result: the slot it
				 * names is where instantiation installs the use site's fresh meta. Quoting
				 * back to syntax and re-evaluating resolves it against the current scope,
				 * exactly as the value path does for a solved meta.
				 */
				.with({ type: "Var" }, ({ variable }) =>
					Do.let("quoted", () => schedule.quote(ctx.env.length, NF.Constructors.Row(R.Constructors.Variable(variable)))).in(({ quoted }) =>
						schedule.eval(quoted),
					),
				)
				.otherwise(nf => {
					throw new Error("Solved meta in row position is not a row or variable: " + shown(ctx, () => display(nf)));
				});
		})
		.with({ type: "Bound" }, function* (v) {
			const ctx = yield* NbE.Env.ask();

			return yield* match(unwrapNeutral(unglue(ctx.env[v.index].nf)))
				.with({ type: "Row" }, value => result<NF.Value>(value))
				.with({ type: "Var" }, val => result(NF.Constructors.Row(R.Constructors.Variable(val.variable))))
				.otherwise(val => {
					throw new Error("Evaluating a row variable that is not a row or a variable: " + shown(ctx, () => display(val)));
				});
		})
		.otherwise(v => {
			throw new Error(`Eval Row Variable: Not implemented yet: ${JSON.stringify(v)}`);
		});
}

export type Project = { tag: "found"; value: NF.Value } | { tag: "blocked" } | { tag: "missing" } | { tag: "not-applicable" };

/**
 * Evaluates only the requested field of a lazy record.
 * This is copattern elimination.
 */
const observe = function* (base: NF.Value & { type: "Abs"; binder: { type: "Nu" } }, label: string): Evaluation<Machine<Project>> {
	const { binder, closure } = base;
	if (closure.type !== "Closure") {
		return yield* result<Project>({ tag: "not-applicable" });
	}

	const row = match(closure.term)
		.with(EB.CtorPatterns.Struct, ({ arg }) => arg.row)
		.otherwise(() => undefined);
	if (!row) {
		return yield* result<Project>({ tag: "not-applicable" });
	}

	return yield* match([R.lookup(row, label), row.tail] as const)
		.with([P.nonNullable, P._], function* ([field]) {
			return yield* Do.let("value", () => NbE.Env.local(_ => EB.open(binder, closure.ctx), schedule.eval(field))).in(({ value }) =>
				result<Project>({ tag: "found", value }),
			);
		})
		.with([P._, P.nonNullable], () => result<Project>({ tag: "blocked" }))
		.otherwise(() => result<Project>({ tag: "missing" }));
};

const project = function* (base: NF.Value, label: string): Evaluation<Machine<Project>> {
	const ctx = yield* NbE.Env.ask();

	const current = match(base)
		.with({ type: "Neutral", kind: "Symbolic", value: NF.Patterns.Label }, ({ value }) => ctx.sigma[value.variable.name]?.value ?? base)
		.otherwise(() => base);

	const lookup = (row: NF.Row): Project =>
		match([R.lookup(row, label), row.tail] as const)
			.with([P.nonNullable, P._], ([value]): Project => ({ tag: "found", value }))
			.with([P._, P.nonNullable], (): Project => ({ tag: "blocked" }))
			.otherwise((): Project => ({ tag: "missing" }));

	return yield* Do.let("known", () => schedule.view(current)).in(function* ({ known }) {
		return yield* match(known)
			.with({ kind: "Sealed", value: NF.Patterns.Nu }, ({ value }) => observe(value, label))
			.otherwise(visible =>
				result(
					match(visible)
						.with({ kind: "Symbolic" }, (): Project => ({ tag: "blocked" }))
						.with({ kind: "Blocked" }, (): Project => ({ tag: "blocked" }))
						.with({ kind: "Sealed", value: NF.Patterns.Row }, ({ value }) => lookup(value.row))
						.with({ kind: "Sealed", value: NF.Patterns.Struct }, ({ value }) => lookup(value.arg.row))
						.with({ kind: "Sealed", value: NF.Patterns.Schema }, ({ value }) => lookup(value.arg.row))
						.otherwise((): Project => ({ tag: "not-applicable" })),
				),
			);
	});
};

const projectValue = function* (base: NF.Value, label: string): Evaluation<Machine<NF.Value>> {
	return yield* Do.let("found", () => project(base, label)).in(({ found }) =>
		result(
			match(found)
				.with({ tag: "found" }, ({ value }) => value)
				.with({ tag: "missing" }, (): NF.Value => {
					throw new Error(`Projection: label ${label} not found`);
				})
				.otherwise(() => NF.Constructors.StuckProj(base, label)),
		),
	);
};

const overwrite = <T, V>(row: R.Row<T, V>, label: string, value: T): R.Row<T, V> =>
	R.Constructors.Row(
		row.entries.some(entry => entry.label === label)
			? row.entries.map(entry => (entry.label === label ? { label, value } : entry))
			: [...row.entries, { label, value }],
		row.tail,
	);

const inject = function* (base: NF.Value, label: string, injected: NF.Value): Evaluation<Machine<NF.Value | undefined>> {
	return yield* Do.let("known", () => schedule.view(base)).in(({ known }) =>
		match(known)
			/*
			 * TODO: injection into a lazy Nu. Strict records are plain structs by the time they are injected into,
			 * and nothing builds a lazy one yet. The old arm below needs porting to the frame representation:
			 * overwrite the field in the body and in `binder.scoped`, extend `binder.labels`, and rebuild with
			 * `NF.Constructors.Nu(binder, closure)`; the annotation slots it maintains no longer exist.
			 */
			// .with({ kind: "Sealed", value: NF.Patterns.Nu }, function* ({ value }) {
			// 	if (value.closure.type !== "Closure" || value.binder.annotation.type !== "Row") {
			// 		return yield* result(undefined);
			// 	}
			// 	const body = match(value.closure.term)
			// 		.with(EB.CtorPatterns.Struct, ({ arg }) => arg.row)
			// 		.otherwise(() => undefined);
			// 	if (!body) {
			// 		return yield* result(undefined);
			// 	}
			//
			// 	const annotation = NF.Constructors.Row(overwrite(value.binder.annotation.row, label, NF.Irrelevant));
			// 	const ctx = yield* NbE.Env.ask();
			// 	return yield* Do.let("quoted", Quoting.quote(ctx.env.length + 1, injected)).in(({ quoted }) =>
			// 		result(
			// 			NF.Constructors.Nu(
			// 				value.binder.variable,
			// 				annotation,
			// 				NF.Constructors.Closure(value.closure.ctx, EB.Constructors.Struct(overwrite(body, label, quoted))),
			// 			),
			// 		),
			// 	);
			// })
			.with({ kind: "Sealed", value: NF.Patterns.Struct }, { kind: "Sealed", value: NF.Patterns.Schema }, ({ value }) =>
				result(NF.Constructors.App(value.func, NF.Constructors.Row(overwrite(value.arg.row, label, injected)), value.icit)),
			)
			.with({ kind: "Sealed", value: NF.Patterns.Row }, ({ value }) => result(NF.Constructors.Row(overwrite(value.row, label, injected))))
			.otherwise(() => result(undefined)),
	);
};

const injectValue = function* (base: NF.Value, label: string, injected: NF.Value): Evaluation<Machine<NF.Value>> {
	return yield* Do.let("replaced", () => inject(base, label, injected)).in(({ replaced }) =>
		result(replaced ?? NF.Constructors.StuckInj(base, label, injected)),
	);
};

/**
 * The machine's operations, in the only form the evaluation path may use: they schedule
 * their contractum and produce a result through the machine. A value-returning twin would
 * re-enter `evaluate`, making host depth track the program's recursion depth rather than
 * the machine's frame count — the trampoline only bounds work that is scheduled.
 */
export const schedule = {
	quote: Quoting.quote,

	/** Schedules a term: the driver reads it, and its result is the term's value. */
	*eval(term: EB.Term): Evaluation<Machine<NF.Value>> {
		return yield* Stack.push<NF.Value, Scope, EB.Term>(yield* scope(), term);
	},

	/** Applies a function value to an argument, deferring the body rather than driving it. */
	*reduce(nff: NF.Value, nfa: NF.Value, icit: Elimination): Evaluation<Machine<NF.Value>> {
		return yield* match([nff, nfa])
			.with([{ type: "Neutral", kind: "Sealed" }, P._], function* ([{ value }]) {
				return yield* result(NF.Constructors.Neutral("Sealed", NF.Constructors.App(value, nfa, icit)));
			})
			.with([{ type: "Neutral", kind: "Blocked" }, P._], function* ([{ value }]) {
				return yield* result(NF.Constructors.Neutral("Blocked", NF.Constructors.App(value, nfa, icit)));
			})
			.with([{ type: "Modal" }, P._], function* ([{ value }]) {
				console.warn("Applying a modal function. The modality of the argument will be ignored. What should happen here?");
				return yield* schedule.reduce(value, nfa, icit);
			})
			/* The folded face grows with the glue itself at its head, so taking the application apart yields glued values, never a bare reference. */
			.with([NF.Patterns.Glued, P._], ([glued]) =>
				Do.let("applied", () => schedule.reduce(glued.unfolded, nfa, icit)).in(({ applied }) =>
					result(NF.Constructors.Glued(NF.Constructors.App(glued, nfa, icit), applied)),
				),
			)
			.with([{ type: "Abs", binder: { type: "Mu" } }, P._], [NF.Patterns.Nu, P._], function* () {
				// Do not unfold mu during normalization - defer to unification
				return yield* result(NF.Constructors.Neutral("Sealed", NF.Constructors.App(nff, nfa, icit)));
			})
			.with([NF.Patterns.Existential, P._], ([ex, arg]) => schedule.continue(ex, schedule.reduce(ex.body.value, arg, icit)))
			.with([P._, NF.Patterns.Existential], ([fn, ex]) => schedule.continue(ex, schedule.reduce(fn, ex.body.value, icit)))
			.otherwise(() => {
				const observe = (value: NF.Value): Evaluation<Machine<View>> =>
					Do.let("known", () => schedule.view(value)).in(({ known }) =>
						match(known)
							.with(View.Sealed(NF.Patterns.Modal), ({ value }) => observe(value.value))
							.otherwise(() => result(known)),
					);

				const erased = nff.type === "External" && !runtime(icit);
				return Do.let("argument", () => (erased ? result(undefined) : observe(nfa))).in(({ argument }) =>
					match([nff, argument])
						.with([P._, View.Blocked()], () => Do.let("packed", () => schedule.pack(nfa)).in(({ packed }) => schedule.reduce(nff, packed, icit)))
						.with([{ type: "Neutral", kind: "Symbolic" }, P._], function* () {
							return yield* result(NF.Constructors.Neutral("Blocked", NF.Constructors.App(nff, nfa, icit)));
						})
						.with(
							[{ type: "Abs", binder: { type: P.union("Psi", "Phi") } }, P._],
							([{ binder }]) => binder.type === icit,
							([{ closure, binder }]) => schedule.apply(binder, closure, nfa),
						)
						.with(
							[{ type: "Abs" }, P._],
							([{ binder }]) => binder.type === "Psi" || binder.type === "Phi" || icit === "Psi" || icit === "Phi",
							() => result(NF.Constructors.Neutral("Sealed", NF.Constructors.App(nff, nfa, icit))),
						)
						.with([{ type: "Abs" }, P._], ([{ closure, binder }]) => schedule.apply(binder, closure, nfa))
						.with([{ type: "Lit", value: { type: "Atom" } }, P._], function* ([{ value }]) {
							return yield* result(NF.Constructors.App(NF.Constructors.Lit(value), nfa, icit));
						})
						.with([{ type: "Var", variable: { type: "Meta" } }, P._], function* () {
							const symbolic = NF.Constructors.Neutral("Symbolic", nff);
							return yield* result(NF.Constructors.Neutral("Blocked", NF.Constructors.App(symbolic, nfa, icit)));
						})
						.with([{ type: "Var", variable: { type: "Foreign" } }, P._], function* () {
							return yield* result(NF.Constructors.Neutral("Sealed", NF.Constructors.App(nff, nfa, icit)));
						})
						/*
						 * An over-applied constructor spine: reduce the inner application, then grow the
						 * spine by one. Re-dispatching the result instead would not terminate — an atom
						 * head reduces to the very node it came from.
						 */
						.with([{ type: "App" }, P._], function* ([{ func, arg, icit: argIcit }]) {
							return yield* Do.let("intermediate", () => schedule.reduce(func, arg, argIcit)).in(({ intermediate }) =>
								result(NF.Constructors.App(intermediate, nfa, icit)),
							);
						})
						.with([NF.Patterns.External, P._], ([call]) => result(saturate(NF.Constructors.External(call.name, call, [...call.args, { icit, value: nfa }]))))
						.otherwise(function* () {
							throw new Error("Impossible: Tried to apply a non-function while evaluating: " + JSON.stringify(nff));
						}),
				);
			});
	},

	*continue(pending: Extract<NF.Value, { type: "Existential" }>, work: Evaluation<Machine<NF.Value>>): Evaluation<Machine<NF.Value>> {
		const { variable, annotation, assumptions, body } = pending;
		return yield* NbE.local(
			{
				env: _ => body.ctx,
				residualScope: depth => Math.max(depth, ...[...assumptions.keys()].map(({ lvl }) => lvl + 1)),
			},
			Do.let("value", function* () {
				yield* Stack.enter(yield* scope());
				return yield* work;
			}).in(({ value }) => result(value === body.value ? pending : NF.Constructors.Exists(variable, annotation, { ctx: body.ctx, value }, assumptions))),
		);
	},

	*pack(assumption: NF.Value): Evaluation<Machine<NF.Value>> {
		const ctx = yield* NbE.Env.ask();
		const lvl = yield* NbE.ResidualScope.ask();
		const variable: Extract<NF.Variable, { type: "Bound" }> = { type: "Bound", lvl };
		const name = `$r${lvl}`;
		const value = NF.Constructors.Rigid(lvl);
		const extended = EB.extend(ctx, { type: "Let", variable: name }, value);

		return yield* result(NF.Constructors.Exists(name, NF.Irrelevant, { ctx: extended, value }, new Map([[variable, assumption]])));
	},

	/** Consumes a closure with an argument: the body's scope, or the primop's result, or the continuation's replay. */
	*apply(binder: EB.Binder, closure: NF.Closure, value: NF.Value): Evaluation<Machine<NF.Value>> {
		const extended = (cls: Exclude<NF.Closure, { type: "Continuation" }>) => {
			if (binder.type !== "Sigma") {
				return EB.extend(cls.ctx, binder, value);
			}
			const row = unglue(value);
			assert(row.type === "Row", "Sigma binder should be applied to a Row");
			return EB.extendSigma(cls.ctx, row.row);
		};

		return yield* match(closure)
			.with({ type: "Closure" }, cls => NbE.Env.local(_ => extended(cls), schedule.eval(cls.term)))
			.with({ type: "PrimOp" }, function* (primop) {
				const args = extended(primop)
					.env.slice(0, primop.arity)
					.map(({ nf }) => nf);
				return yield* result(primop.compute(...args));
			})
			.with({ type: "Continuation" }, function* (cont) {
				// Replay the captured continuation with the argument at the shift point.
				return yield* Stack.resume<NF.Value, Scope, EB.Term, Handling>(cont.captured, value);
			})
			.exhaustive();
	},

	/** Runs the alternative that fires; a blocked match results in the suspension so `resume` can retry it. */
	*matching(nf: NF.Value, alts: EB.Alternative[], suspension: NF.Value): Evaluation<Machine<NF.Value>> {
		const ctx = yield* NbE.Env.ask();
		traceMatch(ctx, nf, alts);

		if (alts.length === 0) {
			throw new Error("Match: No alternative matched");
		}

		const [alt, ...rest] = alts;

		return yield* Do.let("verdict", () => schedule.meet(alt.pattern, nf)).in(({ verdict }) =>
			match(verdict)
				.with({ tag: "matched" }, function* ({ bindings }) {
					const extendedCtx = bindings.reduce((_ctx, { binder, nf: bound }) => EB.extend(_ctx, binder, bound), ctx);
					return yield* NbE.Env.local(_ => extendedCtx, schedule.eval(alt.term));
				})
				.with({ tag: "blocked" }, function* () {
					return yield* result(suspension);
				})
				.with({ tag: "mismatch" }, function* () {
					return yield* schedule.matching(nf, rest, suspension);
				})
				.exhaustive(),
		);
	},

	/**
	 * Observes a pattern against a value. Forcing the scrutinee is the only machine work, so it is
	 * scheduled and the dispatch it feeds becomes the frame that receives it; what the recursive
	 * form returned, this hands to `k`.
	 */
	*meet(pattern: EB.Pattern, nf: NF.Value): Evaluation<Machine<Meet>> {
		const immediate = match(pattern)
			.with({ type: "Wildcard" }, () => matched([]))
			.with({ type: "Binder" }, ({ value }) => {
				const binder: EB.Binder = { type: "Pattern", variable: value };
				return matched([{ binder, nf }]);
			})
			.otherwise(() => undefined);

		if (immediate) {
			return yield* result(immediate);
		}

		return yield* Do.let("known", () => schedule.view(nf)).in(function* ({ known }) {
			if (known.kind !== "Sealed") {
				return yield* result(blocked());
			}

			return yield* match([known.value, pattern])
				.with([{ type: "Neutral" }, P._], () => result(blocked()))
				.with([{ type: "Lit" }, { type: "Lit" }], ([value, p]) => result(_.isEqual(value.value, p.value) ? matched([]) : mismatch()))
				.with(
					[NF.Patterns.Array, { type: "List" }],
					([value, p]) => isMatching(R.Patterns.Empty, value.arg.row) && p.patterns.length === 0 && !p.rest,
					() => result(matched([])),
				)
				.with(
					[NF.Patterns.Array, { type: "List" }],
					([, p]) => p.patterns.length === 0 && !p.rest,
					() => result(mismatch()),
				)
				.with([NF.Patterns.Array, { type: "List" }], ([value, p]) => {
					const zip = function* (patterns: EB.Pattern[], row: NF.Row): Evaluation<Machine<Meet>> {
						if (patterns.length === 0) {
							if (!p.rest) {
								return yield* result(matched([]));
							}

							const binder: EB.Binder = { type: "Pattern", variable: p.rest };
							return yield* result(matched([{ binder, nf: NF.Constructors.Array(row) }]));
						}

						const [head, ...tail] = patterns;

						return yield* match(row)
							.with(R.Patterns.NonEmpty, ({ entries: [{ value: element }, ...remaining] }) =>
								Do.let("current", () => schedule.meet(head, element))
									.let("rest", () => zip(tail, R.Constructors.Row(remaining, row.tail)))
									.in(({ current, rest }) => result(combineMeet(current, rest))),
							)
							.otherwise(() => result(mismatch()));
					};

					return zip(p.patterns, value.arg.row);
				})
				.with([NF.Patterns.Schema, { type: "Struct" }], [NF.Patterns.Struct, { type: "Struct" }], ([{ arg }, p]) => meetAll(p.row, arg.row))
				.with([NF.Patterns.Nu, { type: "Struct" }], function* ([value, p]) {
					/* A lazy record is matched by observing only the fields the pattern names, as copatterns would. */
					const shape = R.Constructors.Row<NF.Value, NF.Variable>(value.binder.labels.map(label => ({ label, value: NF.Irrelevant })));
					return yield* meetAll(p.row, shape, label => observe(value, label));
				})
				.with([NF.Patterns.Row, { type: "Row" }], ([value, p]) => meetAll(p.row, value.row))
				.with([NF.Patterns.Tagged, { type: "Variant", row: R.Patterns.NonEmpty }], function* ([{ arg }, p]) {
					const value = NF.TaggedValue.extract(arg.row);
					if (!value) {
						return yield* result(mismatch());
					}

					const rewritten = R.rewrite(p.row, value.label);
					if (E.isLeft(rewritten)) {
						return yield* result(mismatch());
					}

					const arm = rewritten.right;

					return yield* Do.let("payload", () => schedule.meet(arm.value, value.payload))
						.let("rest", () => meetAll(arm.rest, R.Constructors.Empty()))
						.in(({ payload, rest }) => result(combineMeet(payload, rest)));
				})
				.with([NF.Patterns.Variant, { type: "Variant" }], ([{ arg }, p]) => meetAll(p.row, arg.row))
				.with([NF.Patterns.HashMap, { type: "List" }], () => {
					console.warn("List pattern matching not yet implemented");
					return result(matched([]));
				})
				.with([NF.Patterns.Atom, { type: "Var" }], ([{ value }, p]) => result(value.value === p.value ? matched([]) : mismatch()))
				.otherwise(() => result(mismatch()));
		});
	},

	/**
	 * Forces to the first shape a consumer can inspect. Continuing at a solution or a contractum
	 * is handed back to the driver rather than delegated to, so a chain of residuals is a run of
	 * frames and a label or meta that resolves back to itself spends the machine's fuel.
	 */
	*force(value: NF.Value): Evaluation<Machine<NF.Value>> {
		/* A meta reached bare or under a Symbolic wrapper resolves the same way; only the route to it differs. */
		const solved = function* (meta: Extract<NF.Variable, { type: "Meta" }>): Evaluation<Machine<NF.Value>> {
			const solution = Metas.solution(yield* Metas.registry.get(), meta.val);

			return yield* solution ? step(() => schedule.force(solution)) : result(value);
		};

		/* Likewise a blocked elimination, wrapped or bare: retry it, and keep forcing while it progresses. */
		const retry = (subject: NF.Value): Evaluation<Machine<NF.Value>> =>
			Do.let("next", () => schedule.resume(subject)).in(({ next }) => (next === subject ? result(value) : schedule.force(next)));

		return yield* match(value)
			.with({ type: "Neutral", kind: "Sealed" }, NF.Patterns.Glued, () => result(value))
			.with({ type: "Neutral", kind: "Symbolic", value: NF.Patterns.Label }, function* ({ value: label }) {
				const ctx = yield* NbE.Env.ask();

				const next = match(ctx.sigma[label.variable.name])
					.with({ value: { type: "Neutral", kind: "Symbolic", value: NF.Patterns.Label } }, ({ value: placeholder }) =>
						placeholder.value.variable.name === label.variable.name ? value : placeholder,
					)
					.with({ value: P.select() }, resolved => resolved)
					.otherwise(() => value);

				return yield* next === value ? result(value) : step(() => schedule.force(next));
			})
			.with({ type: "Neutral", kind: "Symbolic", value: NF.Patterns.Flex }, ({ value: flex }) => solved(flex.variable))
			.with({ type: "Neutral", kind: "Symbolic" }, () => result(value))
			.with({ type: "Neutral", kind: "Blocked" }, ({ value: blocked }) => retry(blocked))
			.with(NF.Patterns.Flex, ({ variable }) => solved(variable))
			// A resumed computation can retain more results inside its existing binders.
			.with(
				NF.Patterns.Existential,
				ex => ex.assumptions.size > 0,
				ex => schedule.continue(ex, schedule.force(ex.body.value)),
			)
			.otherwise(() => retry(value));
	},

	/**
	 * Merges two modal annotations. Re-runs both liquid predicates against a shared rigid and
	 * conjoins them, which needs application and quotation, so it belongs to the machine rather
	 * than to verification — it is only ever reached from the Modal arm, mid-drive.
	 */
	*combine(a: Modal.Annotations<NF.Value>, b: Modal.Annotations<NF.Value>): Evaluation<Machine<Modal.Annotations<NF.Value>>> {
		const [left, right] = [unglue(a.liquid), unglue(b.liquid)];
		assert(left.type === "Abs" && left.binder.type === "Lambda", "Expected liquid annotation to be a Lambda abstraction");
		assert(right.type === "Abs" && right.binder.type === "Lambda", "Expected liquid annotation to be a Lambda abstraction");
		const ctx = yield* NbE.Env.ask();
		const name = `${left.binder.variable}_and_${right.binder.variable}`;
		const lvl = ctx.env.length;

		return yield* Do.let("anf", () => schedule.apply(left.binder, left.closure, NF.Constructors.Rigid(lvl)))
			.let("bnf", () => schedule.apply(right.binder, right.closure, NF.Constructors.Rigid(lvl)))
			.bind("term", ({ anf, bnf }) => schedule.quote(lvl + 1, DSL.Binop.and(anf, bnf)))
			.in(({ term }) =>
				result({
					quantity: Q.SR.mul(a.quantity, b.quantity),
					liquid: NF.Constructors.Lambda(name, "Explicit", NF.Constructors.Closure(ctx, term), left.binder.annotation),
				}),
			);
	},

	/**
	 * Forces, then reports which neutral kind the result presents. `force`, `view` and `resume`
	 * are the three requests a consumer makes of a value's neutral status, and this is the one
	 * that results in a classification rather than a value. Glue is not a status, so a glued
	 * value is classified by its unfolded face.
	 */
	*view(value: NF.Value): Evaluation<Machine<View>> {
		return yield* Do.let("forced", () => schedule.force(value)).in(({ forced }) =>
			match(forced)
				.with(NF.Patterns.Glued, ({ unfolded }) => schedule.view(unfolded))
				.otherwise(() =>
					result(
						match<NF.Value, View>(forced)
							.with({ type: "Neutral" }, ({ kind, value }) => ({ kind, value }))
							.with(NF.Patterns.Rigid, NF.Patterns.Flex, value => ({ kind: "Symbolic", value }))
							.otherwise(value => ({ kind: "Sealed", value })),
					),
				),
		);
	},

	/**
	 * Retries one suspended elimination. Resulting in the value it was handed means nothing
	 * fired, which is the only signal needed: every arm forces what it inspects first, so a
	 * suspension that survives a retry is stable.
	 */
	*resume(value: NF.Value): Evaluation<Machine<NF.Value>> {
		return yield* match(value)
			.with(NF.Patterns.Proj, function* ({ base, label }) {
				return yield* Do.let("found", () => project(base, label)).in(({ found }) =>
					result(
						match(found)
							.with({ tag: "found" }, ({ value: projected }) => projected)
							.with({ tag: "missing" }, (): NF.Value => {
								throw new Error(`Projection: label ${label} not found`);
							})
							.otherwise(() => value),
					),
				);
			})
			.with(NF.Patterns.Match, function* ({ closure, scrutinee }) {
				assert(closure.type === "Closure", "Blocked match should retain a term closure");
				assert(closure.term.type === "Match", "Blocked match closure should retain a match term");

				return yield* NbE.Env.local(_ => closure.ctx, schedule.matching(scrutinee, closure.term.alternatives, value));
			})
			.with(NF.Patterns.Inj, function* ({ base, label, injected }) {
				return yield* Do.let("replaced", () => inject(base, label, injected)).in(({ replaced }) => result(replaced ?? value));
			})
			.with(NF.Patterns.App, ({ func, arg, icit: appIcit }) =>
				Do.let("forced", () => schedule.force(func)).in(({ forced }) => (forced === func ? result(value) : schedule.reduce(forced, arg, appIcit))),
			)
			.with(NF.Patterns.External, NF.External.saturated, call =>
				group(
					call.args.map(
						({ icit, value }) =>
							() =>
								runtime(icit) ? schedule.force(value) : result(value),
					),
					forced => {
						const changed = forced.some((arg, i) => arg !== call.args[i].value);
						const next = changed
							? NF.Constructors.External(
									call.name,
									call,
									call.args.map(({ icit }, i) => ({ icit, value: forced[i] })),
								)
							: call;
						return result(O.getOrElseW(() => (changed ? NF.Constructors.Neutral("Blocked", next) : call))(tryCompute(next)));
					},
				),
			)
			.otherwise(() => result(value));
	},
};

/** The driven form of `schedule.reduce`, for consumers outside the evaluation path. */
export function* reduce(nff: NF.Value, nfa: NF.Value, icit: Elimination): Evaluation<NF.Value> {
	const ctx = yield* NbE.Env.ask();

	return yield* drive(
		(function* () {
			yield* Stack.enter(yield* scope());
			return yield* schedule.reduce(nff, nfa, icit);
		})(),
		steps => `Reduction exceeded maximum steps (${steps}). Possible infinite loop applying: ${shown(ctx, () => display(nff))}`,
	);
}

/**
 * The driven form of `schedule.apply`, for consumers outside the evaluation path — quoting,
 * arity, unification, generalization, verification. Converting those to schedule is the
 * remaining step; it deletes this wrapper rather than changing what it wraps.
 */
export function* apply(binder: EB.Binder, closure: NF.Closure, value: NF.Value): Evaluation<NF.Value> {
	const ctx = yield* NbE.Env.ask();

	return yield* drive(
		(function* () {
			yield* Stack.enter(yield* scope());
			return yield* schedule.apply(binder, closure, value);
		})(),
		steps => `Application exceeded maximum steps (${steps}). Possible infinite loop applying ${binder.variable} to: ${shown(ctx, () => display(value))}`,
	);
}

export type View = { kind: NF.Neutral; value: NF.Value };

/** Patterns over a view: a kind, optionally refined by a pattern over the structure it classifies. */
const classified = <const K extends NF.Neutral>(kind: K) => {
	function pattern(): { kind: K };
	function pattern<const V>(value: V): { kind: K; value: V };
	function pattern(...value: [] | [unknown]) {
		return match(value)
			.with([], () => ({ kind }))
			.otherwise(([structure]) => ({ kind, value: structure }));
	}
	return pattern;
};

export const View = {
	Sealed: classified("Sealed"),
	Symbolic: classified("Symbolic"),
	Blocked: classified("Blocked"),
	Flex: { kind: "Symbolic", value: NF.Patterns.Flex } as const,
	Rigid: { kind: "Symbolic", value: NF.Patterns.Rigid } as const,
};

/** The driven form of `schedule.resume`; getting the same value back means nothing fired. */
export function* resume(value: NF.Value): Evaluation<Option<NF.Value>> {
	const ctx = yield* NbE.Env.ask();
	const next = yield* drive(
		schedule.resume(value),
		steps => `Resumption exceeded maximum steps (${steps}). Possible infinite loop resuming: ${shown(ctx, () => display(value))}`,
	);

	return next === value ? O.none : O.some(next);
}

/** The driven form of `schedule.force`, for consumers outside the evaluation path. */
export function* force(value: NF.Value): Evaluation<NF.Value> {
	const ctx = yield* NbE.Env.ask();

	return yield* drive(
		schedule.force(value),
		steps => `Forcing exceeded maximum steps (${steps}). Possible cycle in a label or meta solution for: ${shown(ctx, () => display(value))}`,
	);
}

export function* view(value: NF.Value): Evaluation<View> {
	const ctx = yield* NbE.Env.ask();

	return yield* drive(
		schedule.view(value),
		steps => `Observation exceeded maximum steps (${steps}). Possible cycle in a label or meta solution for: ${shown(ctx, () => display(value))}`,
	);
}

/*
 * Strips the wrappers that carry no structural content: Symbolic marks an unknown,
 * Sealed protects a concrete value, and under either sits the value itself. Blocked
 * stays — it is the only thing distinguishing a suspended elimination from a
 * reducible one, so consumers match it through the Stuck* patterns.
 */
export const unwrapNeutral = (value: NF.Value): NF.Value => {
	return match(value)
		.with({ type: "Neutral", kind: P.union("Symbolic", "Sealed") }, ({ value }) => unwrapNeutral(value))
		.otherwise(() => value);
};

/**
 * The unfolded face, for the machine's own reads of a raw value. Pure, so it sees through glue
 * without also resolving metas or resuming eliminations: mid-evaluation, forcing is a scheduling
 * decision, not an observation. Consumers outside the machine observe through `view`.
 */
export const unglue = (value: NF.Value): NF.Value =>
	match(value)
		.with(NF.Patterns.Glued, ({ unfolded }) => unglue(unfolded))
		.otherwise(() => value);

/** Whether a value is an unsolved meta once the informationless wrappers are off. Recursive peeling, so no finite pattern expresses it. */
export const isFlex = (value: NF.Value): boolean =>
	match(unwrapNeutral(value))
		.with(NF.Patterns.Flex, () => true)
		.otherwise(() => false);

export const ignoreModal = (value: NF.Value): NF.Value => {
	return match(value)
		.with({ type: "Modal" }, ({ value }) => ignoreModal(value))
		.otherwise(() => value);
};

const saturate = (call: NF.External): NF.Value => {
	if (!NF.External.saturated(call)) {
		return call;
	}
	return O.getOrElseW(() => NF.Constructors.Neutral("Blocked", call))(tryCompute(call));
};

const tryCompute = (call: NF.External): Option<NF.Value> => {
	if (!call.compute) {
		return O.some(NF.Constructors.Neutral("Sealed", call));
	}
	const args = NF.External.operands(call);
	return args.some(arg => blocksExternal(arg)) ? O.none : O.some(call.compute(...args.map(operand)));
};

/** What a primitive computes on: the value under its refinements and under the reference it was reached through. */
const operand = (value: NF.Value): NF.Value =>
	match(value)
		.with(NF.Patterns.Modal, NF.Patterns.Sealed, ({ value }) => operand(value))
		.with(NF.Patterns.Glued, ({ unfolded }) => operand(unfolded))
		.otherwise(() => value);

/*
 * An opaque foreign operand leaves an external call blocked because its value is unavailable during normalization.
 * Partial externals remain callable while their argument list is incomplete.
 */
const blocksExternal = (value: NF.Value, supplied = 0): boolean =>
	match(operand(value))
		.with(NF.Patterns.Unresolved, NF.Patterns.Foreign, () => true)
		.with(NF.Patterns.App, ({ func, icit }) => blocksExternal(func, runtime(icit) ? supplied + 1 : supplied))
		.with(NF.Patterns.External, call => NF.External.saturated(call, supplied))
		.otherwise(() => false);

export const builtinsOps = ["+", "-", "*", "/", "&&", "||", "==", "!=", "<", ">", "<=", ">=", "%"];

export type MeetResult = { binder: EB.Binder; nf: NF.Value };
export type Meet = { tag: "matched"; bindings: MeetResult[] } | { tag: "mismatch" } | { tag: "blocked" };

const matched = (bindings: MeetResult[]): Meet => ({ tag: "matched", bindings });
const mismatch = (): Meet => ({ tag: "mismatch" });
const blocked = (): Meet => ({ tag: "blocked" });

const combineMeet = (left: Meet, right: Meet): Meet =>
	match([left, right])
		.with([{ tag: "mismatch" }, P._], [P._, { tag: "mismatch" }], mismatch)
		.with([{ tag: "blocked" }, P._], [P._, { tag: "blocked" }], blocked)
		.with([{ tag: "matched" }, { tag: "matched" }], ([l, r]) => matched([...l.bindings, ...r.bindings]))
		.exhaustive();

/** When `observe` is given, fields are read through it and `vals` only supplies the labels. */
const meetAll = function* (
	pats: R.Row<EB.Pattern, string>,
	vals: NF.Row,
	observe?: (label: string) => Evaluation<Machine<Project>>,
): Evaluation<Machine<Meet>> {
	return yield* match([pats, vals] as const)
		.with([R.Patterns.Empty, P._], () => result(matched([])))
		.with([R.Patterns.Tail, P._], ([{ tail }]) => {
			const binder: EB.Binder = { type: "Pattern", variable: tail };
			return result(matched([{ binder, nf: NF.Constructors.Row(vals) }]));
		})
		.with(
			[R.Patterns.NonEmpty, R.Patterns.NonEmpty],
			function* ([
				{
					entries: [{ label, value: pattern }, ...remaining],
				},
			]) {
				const rewritten = R.rewrite(vals, label);
				if (E.isLeft(rewritten)) {
					return yield* result(mismatch());
				}

				const field = rewritten.right;

				const current = () =>
					observe
						? Do.let("projected", () => observe(label)).in(({ projected }) =>
								match(projected)
									.with({ tag: "found" }, ({ value }) => schedule.meet(pattern, value))
									.with({ tag: "blocked" }, () => result(blocked()))
									.otherwise(() => result(mismatch())),
							)
						: schedule.meet(pattern, field.value);

				return yield* Do.let("current", current)
					.let("rest", () => meetAll(R.Constructors.Row(remaining, pats.tail), field.rest, observe))
					.in(({ current, rest }) => result(combineMeet(current, rest)));
			},
		)
		.otherwise(() => result(mismatch()));
};

/**
 * The driven form: runs the observation on the machine and results in the verdict it reached.
 * A verdict is not an `NF.Value`, so it cannot come back over the result stack; the terminal
 * continuation hands it out instead.
 */
export function* meet(pattern: EB.Pattern, nf: NF.Value): Evaluation<Meet> {
	return yield* drive(schedule.meet(pattern, nf), steps => `Pattern observation exceeded maximum steps (${steps}).`);
}
