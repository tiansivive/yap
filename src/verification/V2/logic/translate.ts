import * as N from "fp-ts/number";
import * as RM from "fp-ts/ReadonlyMap";
import { takeWhile } from "lodash";
import { isMatching, match, P } from "ts-pattern";

import * as Eff from "@yap/utils/effects";

import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Metas from "@yap/elaboration/shared/metas";

import {
	OP_ADD,
	OP_AND,
	OP_DIV,
	OP_EQ,
	OP_GT,
	OP_GTE,
	OP_LT,
	OP_LTE,
	OP_LIVE,
	OP_MUL,
	OP_NEQ,
	OP_NOT,
	OP_OR,
	OP_SUB,
	primopMapping,
	PrimOps,
} from "@yap/shared/lib/primitives";

import type { Elimination } from "@yap/shared/implicitness";
import type { IVL } from "../../solver/ivl/types";
import { Build } from "../../solver/ivl/build";
import { reader, names, state, State, definitions, supply, argumentsByPredicate, type Verification } from "../effects";
import type { Hypothesis } from "../../solver/ivl/context";

const BooleanExternal = { ...NF.Patterns.External, name: P.union(OP_EQ, OP_NEQ, OP_LT, OP_GT, OP_LTE, OP_GTE, OP_AND, OP_OR, OP_NOT, OP_LIVE) } as const;
const Arithmetic = { ...NF.Patterns.External, name: P.union(OP_ADD, OP_SUB, OP_MUL, OP_DIV) } as const;

export const live = function* (current: NF.Value, payload: NF.Value, result: NF.Value, identity: NF.Value): Verification<IVL.Formula> {
	const { value } = yield* NF.view(current);
	const ambient = function* () {
		const call = NF.Constructors.External(OP_LIVE, PrimOps[OP_LIVE], [current, payload, result, identity]);
		return Build.atom("=", yield* external(call), Build.bool(true));
	};
	return yield* match(value)
		.with(
			NF.Patterns.Existential,
			ex => ex.assumptions.size > 0,
			function* ({ assumptions, body }) {
				return yield* definitions.local(
					outer => new Map([...outer, ...[...assumptions].map(([variable, value]) => [variable.lvl, value] as const)]),
					live(body.value, payload, result, identity),
				);
			},
		)
		.with(NF.Patterns.Rigid, function* ({ variable }) {
			const env = yield* definitions.ask();
			const definition = env.get(variable.lvl);
			if (!definition) {
				return yield* ambient();
			}
			return yield* live(definition, payload, result, identity);
		})
		.with(State.Patterns.empty, function* () {
			return Build.false_();
		})
		.with(State.Patterns.insert, function* ({ args: [, previous, added] }) {
			const installed = yield* term(added);
			const requested = yield* term(identity);
			/* Installing an identity preserves every handler available in the previous state.
			 * Membership holds when the requested identity matches this installation or was available before it. */
			const availableBeforeInsertion = yield* live(previous, payload, result, identity);
			return Build.or(Build.atom("=", installed, requested), availableBeforeInsertion);
		})
		.otherwise(ambient);
};

export const mkSort = function* (nf: NF.Value): Verification<IVL.Sort> {
	const ctx = yield* reader.ask();
	const { value: structure } = yield* NF.view(nf);
	return yield* match(structure)
		.with({ type: "Modal" }, function* (m) {
			return yield* mkSort(m.value);
		})
		.with(NF.Patterns.Lit, function* (l) {
			return match(l.value)
				.with({ type: "Atom" }, ({ value }) => {
					const map: Record<string, IVL.Sort> = {
						Num: Build.Real,
						Int: Build.Int,
						Bool: Build.Bool,
						String: Build.String,
						Unit: Build.Unit,
						Type: Build.uninterpreted("Type"),
						Row: Build.Row,
					};
					return map[value] ?? Build.uninterpreted(value);
				})
				.otherwise(() => {
					throw new Error("Unsupported literal in sort mapping");
				});
		})
		.with(NF.Patterns.Row, function* () {
			return Build.Row;
		})
		.with(NF.Patterns.Sigma, NF.Patterns.SigmaV2, NF.Patterns.Nu, NF.Patterns.Schema, NF.Patterns.Variant, NF.Patterns.Indexed, function* () {
			return Build.uninterpreted("Schema");
		})
		.with(NF.Patterns.Mu, function* (mu) {
			return Build.uninterpreted(`Mu_${mu.binder.source}`);
		})
		.with(NF.Patterns.Lambda, function* () {
			return Build.uninterpreted("Function");
		})
		.with(NF.Patterns.App, function* ({ func, arg }) {
			const fSort = yield* mkSort(func);
			const aSort = yield* mkSort(arg);
			return Build.uninterpreted(`App_${sortName(fSort)}_${sortName(aSort)}`);
		})
		.with({ type: "Abs" }, function* ({ binder, closure }) {
			const body = yield* NF.apply(binder, closure, NF.Constructors.Rigid(ctx.env.length));
			const argSort = yield* mkSort(binder.annotation);
			const retSort = yield* scope(yield* supply.freshFrom(binder.variable), binder, binder.annotation, mkSort(body));
			return Build.fn([argSort], retSort);
		})
		.with({ type: "Existential" }, function* (ex) {
			return yield* reader.local(
				() => ex.body.ctx,
				scope(yield* supply.freshFrom(ex.variable), { type: "Pi", variable: ex.variable }, ex.annotation, mkSort(ex.body.value)),
			);
		})
		.with({ type: "External" }, function* (e) {
			return Build.uninterpreted(`External:${e.name}`);
		})
		.with(NF.Patterns.DepLabel, NF.Patterns.NuLabel, ({ variable }) => mkSort(variable.annotation))
		.with(NF.Patterns.Var, function* (v) {
			if (v.variable.type === "Bound") {
				return yield* mkSort(ctx.env[EB.lvl2idx(ctx, v.variable.lvl)].type[2]);
			}
			if (v.variable.type === "Meta") {
				const registry = yield* Metas.registry.get();
				const ty = Metas.solution(registry, v.variable.val);
				if (!ty) {
					throw new Error("Unconstrained meta variable in verification");
				}
				return yield* mkSort(ty);
			}
			return Build.uninterpreted(v.variable.name);
		})
		.otherwise(function* () {
			throw new Error("Unsupported NF.Value in verification sort mapping");
		});
};

const application = function* (nf: NF.Value, input: IVL.Term, icit: Elimination): Verification<IVL.Term> {
	const apply = (head: IVL.Term) => {
		const sort = Build.sortOf(head);
		const app = Build.app(head, [input], sort.tag === "Fn" ? sort.ret : sort);
		return icit === "Explicit" ? app : { ...app, icit };
	};
	const { value } = yield* NF.view(nf);
	return yield* match(value)
		.with(
			NF.Patterns.Existential,
			ex => ex.assumptions.size > 0,
			function* ({ assumptions, body }) {
				return yield* definitions.local(
					outer => new Map([...outer, ...[...assumptions].map(([variable, value]) => [variable.lvl, value] as const)]),
					application(body.value, input, icit),
				);
			},
		)
		.with(NF.Patterns.App, NF.Patterns.Atom, NF.Patterns.External, NF.Patterns.Foreign, function* (fn) {
			return apply(yield* term(fn));
		})
		.with(NF.Patterns.Rigid, function* ({ variable }) {
			const definition = (yield* definitions.ask()).get(variable.lvl);
			return definition ? yield* application(definition, input, icit) : apply(yield* term(nf));
		})
		.with(NF.Patterns.Free, function* ({ variable }) {
			const ctx = yield* reader.ask();
			return apply(Build.const_(variable.name, yield* mkSort(ctx.imports[variable.name][1])));
		})
		.with(NF.Patterns.Flex, function* ({ variable }) {
			const entry = Metas.lookup(yield* Metas.registry.get(), variable.val);
			if (entry?.kind === "Predicate") {
				const env = yield* argumentsByPredicate.asks(args => args.get(entry.meta.val));
				return Build.hole(entry.meta.val, input, env);
			}
			throw new Error(`Expected a predicate in function position, found ${entry?.kind ?? "unregistered"} meta ?${variable.val}`);
		})
		.with(NF.Patterns.Label, NF.Patterns.DepLabel, NF.Patterns.NuLabel, function* ({ variable }) {
			throw new Error(`Unsupported ${variable.type} variable "${variable.name}" in logical function position`);
		})
		.otherwise(function* (value) {
			throw new Error(`Expected a logical function, found ${value.type}`);
		});
};

const external = function* ({ name, args, binders }: NF.External): Verification<IVL.Term> {
	const ctx = yield* reader.ask();
	const incompatible = (): never => {
		throw new Error(`Missing or incompatible foreign signature for ${name}`);
	};
	const signature = ctx.imports[primopMapping[name] ?? name]?.[1] ?? incompatible();
	// Later binders and the result sort may depend on earlier arguments.
	const type = yield* Eff.foldM(args, signature, function* (type, arg) {
		return yield* match(yield* NF.view(type))
			.with(NF.View.Sealed(NF.Patterns.Psi), NF.View.Sealed(NF.Patterns.Phi), NF.View.Sealed(NF.Patterns.Pi), ({ value: { binder, closure } }) =>
				NF.apply(binder, closure, arg),
			)
			.otherwise(incompatible);
	});
	const head = Build.const_(name, yield* mkSort(signature));
	if (args.length === 0) {
		return head;
	}
	const erased = args.flatMap((_, i) => (binders[i].type === "Pi" ? [] : [i]));
	return Build.app(head, yield* Eff.traverse(args, term), yield* mkSort(type), erased);
};

export function* term(nf: NF.Value): Verification<IVL.Term> {
	const result = yield* firstOrder(nf);
	if (!result) {
		throw new Error("Unsupported expression type in verification");
	}
	return result;
}

function* firstOrder(nf: NF.Value): Verification<IVL.Term | undefined> {
	const ctx = yield* reader.ask();
	/* The kind is set aside on purpose: it says why a value is stuck, and a term encodes only its structure. */
	const { value: structure } = yield* NF.view(nf);
	return yield* match(structure)
		.with(
			NF.Patterns.Existential,
			ex => ex.assumptions.size > 0,
			function* ({ assumptions, body }) {
				return yield* definitions.local(
					outer => new Map([...outer, ...[...assumptions].map(([variable, value]) => [variable.lvl, value] as const)]),
					term(body.value),
				);
			},
		)
		.with({ type: "Neutral" }, function* ({ value }) {
			return yield* term(value);
		})
		.with(NF.Patterns.Modal, function* ({ value }) {
			return Build.modal(yield* term(value));
		})
		.with(NF.Patterns.Atom, function* ({ value: { value: name } }) {
			const type = ctx.imports[name]?.[1] ?? NF.Type;
			return Build.const_(name, yield* mkSort(type));
		})
		.with(NF.Patterns.Lit, function* (l) {
			return match(l.value)
				.with({ type: "Num" }, lit => Build.num(lit.value, Build.Real))
				.with({ type: "Bool" }, lit => Build.bool(lit.value))
				.with({ type: "String" }, lit => Build.str(lit.value))
				.with({ type: "unit" }, () => Build.const_("unit", Build.Unit))
				.otherwise(() => {
					throw new Error("Unsupported literal in logical formulas");
				});
		})
		.with(NF.Patterns.App, function* ({ func, arg, icit }) {
			return yield* application(func, yield* term(arg), icit);
		})
		.with(NF.Patterns.DepLabel, function* ({ variable }) {
			return Build.const_(`&${variable.lvl}.${variable.name}`, yield* mkSort(variable.annotation));
		})
		.with(NF.Patterns.NuLabel, function* ({ variable }) {
			return Build.const_(`$${variable.lvl}.${variable.name}`, yield* mkSort(variable.annotation));
		})
		.with(NF.Patterns.Foreign, function* ({ variable }) {
			const [, annotation] = ctx.imports[primopMapping[variable.name] ?? variable.name];
			const sort = yield* mkSort(annotation);
			return Build.const_(variable.name, sort);
		})
		.with(NF.Patterns.Rigid, function* ({ variable }) {
			const env = yield* definitions.ask();
			const definition = env.get(variable.lvl);
			if (!definition) {
				const entry = ctx.env[EB.lvl2idx(ctx, variable.lvl)];
				const sort = yield* mkSort(entry.type[2]);
				return Build.var_(nameAt(yield* names.ask(), variable.lvl), sort);
			}
			return yield* term(definition);
		})
		.with(NF.Patterns.Var, function* (v) {
			if (v.variable.type === "Free") {
				const [t] = ctx.imports[v.variable.name];
				const evaluated = yield* NF.evaluate(t);
				return yield* term(evaluated);
			}
			if (v.variable.type === "Meta") {
				const entry = Metas.lookup(yield* Metas.registry.get(), v.variable.val);
				if (entry?.kind === "Predicate") {
					throw new Error(`Expected an argument for predicate ?${entry.meta.val}`);
				}
				return Build.const_(`?${v.variable.val}`, Build.uninterpreted("Any"));
			}
			if (v.variable.type === "Label") {
				const name = v.variable.name;
				const sig = ctx.sigma[name];
				if (sig) {
					const symbolic = match(sig.value)
						.with({ type: "Neutral", kind: "Symbolic", value: { type: "Var", variable: { type: "Label" } } }, () => true)
						.otherwise(() => false);
					if (!symbolic) {
						return yield* term(sig.value);
					}
				}
				const ty = ctx.labels[name];
				const sort = ty ? yield* mkSort(ty) : Build.uninterpreted("Label");
				return Build.const_(name, sort);
			}
			throw new Error(`Unsupported variable in formula translation: ${v.variable.type} (${JSON.stringify(v.variable)})`);
		})
		.with(BooleanExternal, NF.External.saturated, function* () {
			return Build.prop(yield* formula(nf));
		})
		.with(
			Arithmetic,
			e => NF.External.saturated(e),
			function* (e) {
				const [left, right] = yield* Eff.traverse(NF.External.operands(e), term);
				return match(e.name)
					.with(OP_ADD, () => Build.arith("+", left, right, Build.Real))
					.with(OP_SUB, () => Build.arith("-", left, right, Build.Real))
					.with(OP_MUL, () => Build.arith("*", left, right, Build.Real))
					.with(OP_DIV, () => Build.arith("/", left, right, Build.Real))
					.exhaustive();
			},
		)
		.with(NF.Patterns.External, external)
		.otherwise(() => Eff.of(undefined));
}

export const formula = function* (nf: NF.Value): Verification<IVL.Formula> {
	/* As in `term`, the kind is set aside: a formula encodes only the structure. */
	const { value: structure } = yield* NF.view(nf);
	return yield* match(structure)
		.with(
			NF.Patterns.Existential,
			ex => ex.assumptions.size > 0,
			function* ({ assumptions, body }) {
				return yield* definitions.local(
					outer => new Map([...outer, ...[...assumptions].map(([variable, value]) => [variable.lvl, value] as const)]),
					formula(body.value),
				);
			},
		)
		.with(NF.Patterns.Rigid, function* ({ variable }) {
			const env = yield* definitions.ask();
			const definition = env.get(variable.lvl);
			if (!definition) {
				return Build.atom("=", yield* term(nf), Build.bool(true));
			}
			return yield* formula(definition);
		})
		.with({ type: "Neutral" }, function* ({ value }) {
			return yield* formula(value);
		})
		.with({ type: "Modal" }, function* ({ value }) {
			return yield* formula(value);
		})
		.with(NF.Patterns.Lit, function* ({ value }) {
			if (value.type === "Bool") {
				return value.value ? Build.true_() : Build.false_();
			}
			return Build.atom("=", yield* term(nf), Build.bool(true));
		})
		.with(NF.Patterns.External, function* (call) {
			const args = NF.External.operands(call);
			return yield* match(call.name)
				.with(OP_LIVE, function* () {
					const [current, payload, result, identity] = args;
					return yield* live(current, payload, result, identity);
				})
				.with(OP_AND, function* () {
					return Build.and(yield* formula(args[0]), yield* formula(args[1]));
				})
				.with(OP_OR, function* () {
					return Build.or(yield* formula(args[0]), yield* formula(args[1]));
				})
				.with(OP_NOT, function* () {
					return Build.not(yield* formula(args[0]));
				})
				.with(OP_EQ, function* () {
					return Build.atom("=", yield* term(args[0]), yield* term(args[1]));
				})
				.with(OP_NEQ, function* () {
					return Build.atom("!=", yield* term(args[0]), yield* term(args[1]));
				})
				.with(OP_GT, function* () {
					return Build.atom(">", yield* term(args[0]), yield* term(args[1]));
				})
				.with(OP_GTE, function* () {
					return Build.atom(">=", yield* term(args[0]), yield* term(args[1]));
				})
				.with(OP_LT, function* () {
					return Build.atom("<", yield* term(args[0]), yield* term(args[1]));
				})
				.with(OP_LTE, function* () {
					return Build.atom("<=", yield* term(args[0]), yield* term(args[1]));
				})
				.otherwise(function* () {
					return Build.atom("=", yield* term(nf), Build.bool(true));
				});
		})
		.otherwise(function* () {
			return Build.atom("=", yield* term(nf), Build.bool(true));
		});
};

const nameAt = (bound: ReadonlyMap<number, string>, lvl: number): string =>
	match(bound.get(lvl))
		.with(undefined, () => {
			throw new Error(`No IVL name for the variable at level ${lvl}`);
		})
		.otherwise(name => name);

// In g 5 z, the closure for g's second parameter still binds the first to 5.
// Reducing the open refinement gives just κ(z), so keep the earlier arguments at their lexical levels.
export function* argument<A>(domain: NF.Value, { ctx }: NF.Closure, program: Verification<A>): Verification<A> {
	const { value } = yield* NF.view(domain);
	const predicate = value.type === "Modal" ? (yield* NF.view(value.modalities.liquid)).value : value;
	if (!isMatching(NF.Patterns.Flex, predicate)) {
		return yield* program;
	}
	const applied = takeWhile(ctx.env, entry => entry.name.type === "Pi" || entry.name.type === "Psi");
	const actuals = yield* Eff.traverse(applied, function* (entry, index) {
		const actual = yield* firstOrder(entry.nf);
		return actual ? [[ctx.env.length - 1 - index, actual] as const] : [];
	});
	const bind = RM.upsertAt(N.Eq)<IVL.Hole["env"]>(predicate.variable.val, new Map(actuals.flat()));
	return yield* argumentsByPredicate.local(bind, program);
}

export const scope = function* <A>(name: string, binder: EB.Binder, annotation: NF.Value, program: Verification<A>): Verification<A> {
	const lvl = (yield* reader.ask()).env.length;
	return yield* reader.local(
		c => EB.bind(c, binder, annotation),
		names.local(
			bound => new Map([...bound, [lvl, name]]),
			match(binder)
				.with({ type: "Psi" }, () => state.local(() => NF.Constructors.Rigid(lvl), program))
				.otherwise(() => program),
		),
	);
};

export const bindings = function* (target: { local: string } | { definition: string } | { witness: string }, annotation: NF.Value): Verification<Hypothesis[]> {
	// Opening an existential adds a witness to the context, so record the local's position before we open its type.
	const level = (yield* reader.ask()).env.length;
	const binding = (sort: IVL.Sort): Hypothesis["binding"] =>
		match(target)
			.with({ local: P.string }, ({ local }) => ({ tag: "Local" as const, binder: { name: local, sort }, level }))
			.with({ definition: P.string }, ({ definition }) => ({ tag: "Let" as const, binder: { name: definition, sort }, level }))
			.with({ witness: P.string }, ({ witness }) => ({ tag: "Witness" as const, binder: { name: witness, sort } }))
			.exhaustive();
	return yield* open(annotation);

	function* open(type: NF.Value): Verification<Hypothesis[]> {
		return yield* match(yield* NF.view(type))
			.with(NF.View.Sealed({ type: "Existential" }), function* ({ value: ex }): Verification<Hypothesis[]> {
				const witness = yield* supply.freshFrom(ex.variable);
				const inner = yield* reader.local(() => ex.body.ctx, scope(witness, { type: "Pi", variable: ex.variable }, ex.annotation, open(ex.body.value)));
				const outer = yield* reader.local(() => ex.body.ctx, bindings({ witness }, ex.annotation));
				return [...outer, ...inner];
			})
			.with(NF.View.Sealed(NF.Patterns.Pi), NF.View.Sealed(NF.Patterns.Psi), () => Eff.of<Hypothesis[]>([]))
			.with(NF.View.Sealed(NF.Patterns.Modal), function* ({ value: { modalities } }) {
				const entry = binding(yield* mkSort(type));
				const value = NF.Constructors.Rigid((yield* reader.ask()).env.length);
				const premise = yield* scope(
					entry.binder.name,
					{ type: "Pi", variable: entry.binder.name },
					type,
					(function* () {
						const applied = yield* NF.reduce(modalities.liquid, value, "Explicit");
						return yield* formula(applied);
					})(),
				);
				return [{ binding: entry, premise }];
			})
			.otherwise(function* () {
				return [{ binding: binding(yield* mkSort(type)) }];
			});
	}
};

const sortName = (s: IVL.Sort): string =>
	match(s)
		.with({ tag: "Bool" }, () => "Bool")
		.with({ tag: "Int" }, () => "Int")
		.with({ tag: "Real" }, () => "Real")
		.with({ tag: "String" }, () => "String")
		.with({ tag: "Unit" }, () => "Unit")
		.with({ tag: "Row" }, () => "Row")
		.with({ tag: "Fn" }, ({ args, ret }) => `Fn_${args.map(sortName).join("_")}_${sortName(ret)}`)
		.with({ tag: "Uninterpreted" }, ({ name }) => name)
		.exhaustive();
