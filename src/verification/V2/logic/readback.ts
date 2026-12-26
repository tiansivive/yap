import assert from "node:assert";
import { isMatching, match, P } from "ts-pattern";
import * as NF from "@yap/elaboration/normalization";
import type * as Metas from "@yap/elaboration/shared/metas";
import * as Lit from "@yap/shared/literals";
import type * as Horn from "../../horn";
import { Patterns, type IVL } from "../../solver/ivl";
import { reader, type Verification } from "../effects";

export function* readback({ annotation, meta }: Metas.Entry, { param, body }: Horn.Predicate): Verification<NF.Value> {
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
	const binary = (op: (a: NF.Value, b: NF.Value) => NF.Value, [a, b]: [IVL.Term, IVL.Term]) => op(term(a), term(b));
	const { ffi } = yield* reader.ask();
	const term = (node: IVL.Term): NF.Value =>
		match(node)
			.with(Patterns.Term.Num, ({ value }) => C.Lit(Lit.Num(Number(value))))
			.with(Patterns.Term.Str, ({ value }) => C.Lit(Lit.String(value)))
			.with(Patterns.Term.Bool, ({ value }) => C.Lit(Lit.Bool(value)))
			.with({ ...Patterns.Term.Const, sort: { tag: "Unit" }, name: "unit" }, () => C.Lit(Lit.unit()))
			.with(Patterns.Term.Const, ({ name, sort }) => {
				const declaration = ctx.ffi[name] ?? ffi[name];
				if (declaration) {
					return C.External(name, declaration);
				}
				if ((sort.tag === "Uninterpreted" && sort.name === "Type") || ctx.imports[name]?.[0].type === "Lit") {
					return C.Atom(name);
				}
				throw new Error(`Not Yet Implemented: readback of constant ${name}`);
			})
			.with(Patterns.Term.Var, ({ name, level }) => {
				// Subtyping can introduce the witness deeper than the predicate's binder. Rebind only that witness when closing the solution.
				if (name === param.name) {
					return C.Rigid(meta.lvl);
				}
				assert(level !== undefined && level >= 0 && level < meta.lvl, `Out-of-scope variable ${name} in Horn solution for ?${meta.val}`);
				return C.Rigid(level);
			})
			.with(Patterns.Term.Arith, ({ op, args }) => binary(arith[op], args))
			.with(Patterns.Term.App, ({ head, args, icit }) => {
				const fn = term(head);
				const values = args.map(term);
				if (fn.type === "External") {
					return C.External(fn.name, fn, [...fn.args, ...values]);
				}
				return values.reduce((f, arg) => C.App(f, arg, icit ?? "Explicit"), fn);
			})
			.with(Patterns.Term.Modal, () => {
				throw new Error("Not Yet Implemented: readback of a modal type argument");
			})
			.with(Patterns.Term.Prop, ({ value }) => formula(value))
			.with(Patterns.Term.Hole, Patterns.Term.Row, unexpected)
			.exhaustive();
	const formula = (node: IVL.Formula): NF.Value =>
		match(node)
			.with(Patterns.Formula.True, () => C.Lit(Lit.Bool(true)))
			.with(Patterns.Formula.False, () => C.Lit(Lit.Bool(false)))
			.with({ tag: "Atom", op: "=", args: [P._, { tag: "Bool", value: true }] }, ({ args }) => term(args[0]))
			.with(Patterns.Formula.Atom, ({ op, args }) => binary(atom[op], args))
			.with(Patterns.Formula.Not, ({ value }) => un.not(formula(value)))
			.with(Patterns.Formula.And, Patterns.Formula.Or, ({ tag, values }) => {
				const args = values.map(formula);
				const combine = tag === "And" ? bin.and : bin.or;
				return args.length ? args.reduce(combine) : C.Lit(Lit.Bool(tag === "And"));
			})
			.with(Patterns.Formula.Implies, ({ left, right }) => bin.or(un.not(formula(left)), formula(right)))
			.with(Patterns.Formula.Forall, Patterns.Formula.Exists, unexpected)
			.exhaustive();
	const closure = yield* reader.local(() => ctx, NF.closeVal(formula(body)));
	return C.Lambda(binder.variable, binder.icit, closure, binder.annotation);
}
