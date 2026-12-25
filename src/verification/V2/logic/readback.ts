import assert from "node:assert";
import { isMatching, match, P } from "ts-pattern";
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
	assert(isMatching(NF.Patterns.Pi, annotation), `Expected a Pi annotation for predicate ?${meta.val}`);
	const {
		binder,
		closure: { ctx },
	} = annotation;
	assert(ctx.env.length === meta.lvl, `Predicate ?${meta.val} was created at level ${meta.lvl} but closes over ${ctx.env.length} bindings`);

	const C = NF.Constructors;
	const { Binop: bin, Unop: un } = NF.DSL;
	// In x + 1 < n, Arith builds the numeric term x + 1 and Atom compares it with n to form a proposition.
	const arith = { "+": bin.add, "-": bin.sub, "*": bin.mul, "/": bin.div };
	const atom = { "=": bin.eq, "!=": bin.neq, ">": bin.gt, "<": bin.lt, ">=": bin.gte, "<=": bin.lte };

	const unexpected = ({ tag }: { tag: string }): never => {
		throw new Error(`Unexpected ${tag} in Horn solution for ?${meta.val}`);
	};
	const binary = function* (op: (a: NF.Value, b: NF.Value) => NF.Value, [a, b]: [IVL.Term, IVL.Term]) {
		const left = yield* term(a);
		const right = yield* term(b);
		return left && right && op(left, right);
	};
	const foreign = function* (name: string, args: NF.Value[]) {
		const type = yield* specialize(ctx.imports[name]?.[1], args);
		const declaration = ctx.ffi[name];
		return type && declaration && { type, value: C.External(name, declaration, args) };
	};
	const reference = function* (node: IVL.Term): Verification<{ type: NF.Value; value: NF.Value } | undefined> {
		return yield* match(node)
			.with(Patterns.Term.Var, ({ name, level }) => {
				// Subtyping can introduce the witness deeper than the predicate's binder. Rebind only that witness when closing the solution.
				if (name === param.name) {
					return Eff.of({ type: binder.annotation, value: C.Rigid(meta.lvl) });
				}
				assert(level !== undefined && level >= 0 && level < meta.lvl, `Out-of-scope variable ${name} in Horn solution for ?${meta.val}`);
				return Eff.of({ type: ctx.env[EB.lvl2idx(ctx, level)].type[2], value: C.Rigid(level) });
			})
			.with(Patterns.Term.Const, ({ name }) => foreign(name, []))
			.with(Patterns.Term.App, function* ({ head, args }) {
				const values = yield* Eff.traverse(args, term);
				if (values.every(arg => arg !== undefined)) {
					return yield* foreign(head, values);
				}
			})
			// A selected effect has a result sort, but recovering the payload and result types needs its dependent signature.
			.with(Patterns.Term.Select, () => Eff.of(undefined))
			.otherwise(unexpected);
	};
	const term = function* (node: IVL.Term): Verification<NF.Value | undefined> {
		return yield* match(node)
			.with(Patterns.Term.Num, ({ value }) => Eff.of(C.Lit(Lit.Num(Number(value)))))
			.with(Patterns.Term.Str, ({ value }) => Eff.of(C.Lit(Lit.String(value))))
			.with(Patterns.Term.Bool, ({ value }) => Eff.of(C.Lit(Lit.Bool(value))))
			.with({ ...Patterns.Term.Const, sort: { tag: "Unit" }, name: "unit" }, () => Eff.of(C.Lit(Lit.unit())))
			.with({ ...Patterns.Term.Const, sort: { tag: "Uninterpreted", name: "Type" } }, ({ name }) => Eff.of(C.Atom(name)))
			.with(Patterns.Term.Arith, ({ op, args }) => binary(arith[op], args))
			.with(Patterns.Term.Select, function* ({ array, index }) {
				const fn = yield* term(array);
				const arg = yield* term(index);
				return fn && arg && C.App(fn, arg, "Explicit");
			})
			.with({ ...Patterns.Term.App, head: State.heads.live }, function* ({ args: [current, identity] }) {
				const state = yield* term(current);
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
			.with(Patterns.Term.Hole, Patterns.Term.Prop, Patterns.Term.Row, unexpected)
			.exhaustive();
	};
	const formula = function* (node: IVL.Formula): Verification<NF.Value | undefined> {
		return yield* match(node)
			.with(Patterns.Formula.True, () => Eff.of(C.Lit(Lit.Bool(true))))
			.with(Patterns.Formula.False, () => Eff.of(C.Lit(Lit.Bool(false))))
			.with({ tag: "Atom", op: "=", args: [P._, { tag: "Bool", value: true }] }, ({ args }) => term(args[0]))
			.with(Patterns.Formula.Atom, ({ op, args }) => binary(atom[op], args))
			.with(Patterns.Formula.Not, function* ({ value }) {
				const arg = yield* formula(value);
				return arg && un.not(arg);
			})
			.with(Patterns.Formula.And, Patterns.Formula.Or, function* ({ tag, values }) {
				const args = yield* Eff.traverse(values, formula);
				const combine = tag === "And" ? bin.and : bin.or;
				return args.length ? args.reduce((a, b) => a && b && combine(a, b)) : C.Lit(Lit.Bool(tag === "And"));
			})
			.with(Patterns.Formula.Implies, function* ({ left, right }) {
				const l = yield* formula(left);
				const r = yield* formula(right);
				return l && r && bin.or(un.not(l), r);
			})
			.with(Patterns.Formula.Forall, Patterns.Formula.Exists, unexpected)
			.exhaustive();
	};
	const value = yield* formula(body);
	if (value) {
		const closure = yield* reader.local(() => ctx, NF.closeVal(value));
		return C.Lambda(binder.variable, binder.icit, closure, binder.annotation);
	}
}
