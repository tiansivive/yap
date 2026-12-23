import { match, P } from "ts-pattern";
import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import type * as Metas from "@yap/elaboration/shared/metas";
import * as Lit from "@yap/shared/literals";
import { OP_LIVE } from "@yap/shared/lib/primitives";
import * as Eff from "@yap/utils/effects";
import type * as Horn from "../../horn";
import { Patterns, type IVL } from "../../solver/ivl";
import { specialize } from "./translate";
import { reader, State, type Verification } from "../effects";

export function* readback({ annotation, meta }: Metas.Entry, { param, body }: Horn.Predicate): Verification<NF.Value | undefined> {
	if (annotation.type !== "Abs" || annotation.binder.type !== "Pi") {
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
	const reference = function* (node: IVL.Term): Verification<{ type: NF.Value; value: NF.Value } | undefined> {
		if (node.tag === "Var") {
			const lvl = node.name === param.name ? meta.lvl : node.level;

			if (lvl === undefined || lvl > meta.lvl) {
				return;
			}
			const type = lvl === meta.lvl ? binder.annotation : ctx.env[EB.lvl2idx(ctx, lvl)]?.type[2];
			return type && { type, value: C.Rigid(lvl) };
		}

		if (node.tag !== "App" && node.tag !== "Const") {
			return;
		}
		const name = node.tag === "App" ? node.head : node.name;
		const args = node.tag === "App" ? yield* Eff.traverse(node.args, read) : [];

		if (!args.every(arg => arg !== undefined)) {
			return;
		}
		return yield* foreign(name, args);
	};
	const foreign = function* (name: string, args: NF.Value[]) {
		const call = yield* specialize(ctx.imports[name]?.[1], args);
		const head = C.Var({ type: "Foreign", name });
		return call && { type: call.type, value: args.reduce((f, arg, i) => C.App(f, arg, call.modes[i]), head) };
	};
	const read = function* (node: IVL.Formula | IVL.Term): Verification<NF.Value | undefined> {
		return yield* match(node)
			.with(Patterns.Term.Num, ({ value }) => Eff.of(C.Lit(Lit.Num(Number(value)))))
			.with(Patterns.Term.Str, ({ value }) => Eff.of(C.Lit(Lit.String(value))))
			.with(Patterns.Term.Bool, ({ value }) => Eff.of(C.Lit(Lit.Bool(value))))
			.with({ ...Patterns.Term.Const, sort: { tag: "Unit" }, name: "unit" }, () => Eff.of(C.Lit(Lit.unit())))
			.with({ ...Patterns.Term.Const, sort: { tag: "Uninterpreted", name: "Type" } }, ({ name }) => Eff.of(C.Atom(name)))
			.with(Patterns.Term.Select, function* ({ array, index }) {
				const fn = yield* read(array);
				const arg = yield* read(index);
				return fn && arg && C.App(fn, arg, "Explicit");
			})
			.with({ ...Patterns.Term.App, head: State.heads.live }, function* ({ args: [current, identity] }) {
				const state = yield* read(current);
				const effect = yield* reference(identity);

				if (!state || !effect) {
					return;
				}
				return yield* match(yield* NF.view(effect.type))
					.with(NF.View.Sealed(NF.Patterns.Effect), function* ({ value }) {
						return (yield* foreign(OP_LIVE, [state, value.func.arg, value.arg, effect.value]))?.value;
					})
					.otherwise(() => Eff.of(undefined));
			})
			.with(Patterns.Term.Var, Patterns.Term.Const, Patterns.Term.App, function* (v) {
				return (yield* reference(v))?.value;
			})
			.with(Patterns.Formula.True, () => Eff.of(C.Lit(Lit.Bool(true))))
			.with(Patterns.Formula.False, () => Eff.of(C.Lit(Lit.Bool(false))))
			.with({ tag: "Atom", op: "=", args: [P._, { tag: "Bool", value: true }] }, ({ args }) => read(args[0]))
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
	const value = yield* read(body);
	if (value) {
		const closure = yield* reader.local(() => ctx, NF.closeVal(value));
		return C.Lambda(binder.variable, binder.icit, closure, binder.annotation);
	}
}
