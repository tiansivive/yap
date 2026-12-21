import { match } from "ts-pattern";
import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import type * as Metas from "@yap/elaboration/shared/metas";
import * as Lit from "@yap/shared/literals";
import { OP_LIVE, PrimOps } from "@yap/shared/lib/primitives";
import * as Eff from "@yap/utils/effects";
import type * as Horn from "../../horn";
import { Patterns, type IVL } from "../../solver/ivl";
import { reader, type Verification } from "../effects";

export function* readback({ annotation, meta }: Metas.Entry, { params, body }: Horn.Predicate): Verification<NF.Value | undefined> {
	if (params.length !== 1 || annotation.type !== "Abs" || annotation.binder.type !== "Pi") {
		return;
	}
	const {
		binder,
		closure: { ctx },
	} = annotation;
	const C = NF.Constructors;
	const { Binop: bin, Unop: un } = NF.DSL;
	const ops = { "=": bin.eq, "!=": bin.neq, ">": bin.gt, "<": bin.lt, ">=": bin.gte, "<=": bin.lte, "+": bin.add, "-": bin.sub, "*": bin.mul, "/": bin.div };
	if (ctx.env.length !== meta.lvl) {
		return;
	}
	// The formal may be a fresh subtyping witness. Outer variables keep their lexical levels.
	const level = (v: IVL.Binder) => (v.name === params[0].name ? meta.lvl : v.level);
	const read = function* (node: IVL.Formula | IVL.Term): Verification<NF.Value | undefined> {
		return yield* match(node)
			.with(Patterns.Term.Var, function* (v) {
				const lvl = level(v);
				return lvl === undefined || lvl > meta.lvl ? undefined : C.Rigid(lvl);
			})
			.with(Patterns.Term.Num, ({ value }) => Eff.of(C.Lit(Lit.Num(Number(value)))))
			.with(Patterns.Term.Str, ({ value }) => Eff.of(C.Lit(Lit.String(value))))
			.with(Patterns.Term.Bool, ({ value }) => Eff.of(C.Lit(Lit.Bool(value))))
			.with({ ...Patterns.Term.Const, sort: { tag: "Unit" }, name: "unit" }, () => Eff.of(C.Lit(Lit.unit())))
			.with({ ...Patterns.Term.Const, sort: { tag: "Uninterpreted", name: "Type" } }, ({ name }) => Eff.of(C.Atom(name)))
			.with(Patterns.Term.Const, ({ name }) => Eff.of(ctx.ffi[name] ? C.Var({ type: "Foreign", name }) : undefined))
			.with(Patterns.Term.Select, function* ({ array, index }) {
				const fn = yield* read(array);
				const arg = yield* read(index);
				return fn && arg && C.App(fn, arg, "Explicit");
			})
			.with({ ...Patterns.Term.App, head: "$state.live" }, ({ args }) => live(args[0], args[1]))
			.with(Patterns.Term.App, function* ({ head, args }) {
				const state = ctx.env.find(entry => entry.name.type === "Psi")?.nf;
				return (yield* foreign(head, args, state))?.value;
			})
			.with(Patterns.Formula.True, () => Eff.of(C.Lit(Lit.Bool(true))))
			.with(Patterns.Formula.False, () => Eff.of(C.Lit(Lit.Bool(false))))
			.with({ tag: "Atom", op: "=", args: [Patterns.Term.App, { tag: "Bool", value: true }] }, ({ args }) => read(args[0]))
			.with(Patterns.Formula.Atom, Patterns.Term.Arith, function* ({ op, args }) {
				const left = yield* read(args[0]);
				const right = yield* read(args[1]);
				return left && right && ops[op](left, right);
			})
			.with(Patterns.Formula.Not, function* ({ value }) {
				const arg = yield* read(value);
				return arg && un.not(arg);
			})
			.with(Patterns.Formula.And, Patterns.Formula.Or, function* ({ tag, values }) {
				const args = yield* Eff.traverse(values, read);
				const combine = tag === "And" ? bin.and : bin.or;
				return args.length ? args.reduce((a, b) => a && b && combine(a, b)) : C.Lit(Lit.Bool(tag === "And"));
			})
			.with(Patterns.Formula.Implies, function* ({ left, right }) {
				const l = yield* read(left);
				const r = yield* read(right);
				return l && r && bin.or(un.not(l), r);
			})
			.otherwise(() => Eff.of(undefined));
	};
	const foreign = function* (name: string, args: IVL.Term[], state?: NF.Value) {
		const type = ctx.imports[name]?.[1];
		return type && (yield* apply(type, C.Var({ type: "Foreign", name }), state, yield* Eff.traverse(args, read)));
	};
	const live = function* (current: IVL.Term, identity: IVL.Term): Verification<NF.Value | undefined> {
		const state = yield* read(current);
		if (!state) {
			return;
		}
		const typed = yield* match(identity)
			.with(Patterns.Term.Var, function* (v) {
				const lvl = level(v);
				if (lvl === undefined) {
					return;
				}
				const type = lvl === meta.lvl ? binder.annotation : ctx.env[EB.lvl2idx(ctx, lvl)]?.type[2];
				return type && { type, value: C.Rigid(lvl) };
			})
			.with(Patterns.Term.Const, ({ name }) => foreign(name, [], state))
			.with(Patterns.Term.App, ({ head, args }) => foreign(head, args, state))
			.otherwise(() => Eff.of(undefined));
		if (typed) {
			return match(yield* NF.view(typed.type))
				.with(NF.View.Sealed(NF.Patterns.Effect), ({ value }) => PrimOps[OP_LIVE].compute(state, value.func.arg, value.arg, typed.value))
				.otherwise(() => undefined);
		}
	};

	const value = yield* read(body);
	if (value) {
		const closure = yield* reader.local(() => ctx, NF.closeVal(value));
		return C.Lambda(binder.variable, binder.icit, closure, binder.annotation);
	}
}

// Restore the call states omitted by IVL and retain the result type for live.
function* apply(
	type: NF.Value,
	value: NF.Value,
	state: NF.Value | undefined,
	args: (NF.Value | undefined)[],
): Verification<{ type: NF.Value; value: NF.Value } | undefined> {
	if (!args.length) {
		return { type, value };
	}
	return yield* match(yield* NF.view(type))
		.with(NF.View.Sealed(NF.Patterns.Psi), NF.View.Sealed(NF.Patterns.Pi), function* ({ value: { binder, closure } }) {
			const arg = binder.type === "Psi" ? state : args[0];
			if (arg) {
				const out = yield* NF.apply(binder, closure, arg);
				const applied = NF.Constructors.App(value, arg, binder.type === "Psi" ? "Psi" : binder.icit);
				return yield* apply(out, applied, state, binder.type === "Psi" ? args : args.slice(1));
			}
		})
		.otherwise(() => Eff.of(undefined));
}
