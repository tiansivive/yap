import * as R from "@yap/shared/rows";
import * as EB from "@yap/elaboration";

import * as Lit from "@yap/shared/literals";
import { Literal } from "@yap/shared/literals";
import { Elimination, Implicitness } from "@yap/shared/implicitness";
import { match, P } from "ts-pattern";
import { Types } from "@yap/utils";

import * as Modal from "@yap/verification/modalities/shared";
import type { Handling } from "../effects";

export const nf_tag: unique symbol = Symbol("NF");

export type Value = Types.Brand<typeof nf_tag, Constructor> & { id: number };
type Constructor =
	| { type: "Var"; variable: Variable }
	| { type: "Lit"; value: Literal }
	| { type: "App"; func: Value; arg: Value; icit: Elimination }
	| { type: "Proj"; base: Value; label: string }
	| { type: "Match"; closure: Closure; scrutinee: Value }
	| { type: "Inj"; base: Value; label: string; injected: Value }
	| { type: "Row"; row: Row }
	| { type: "Abs"; binder: Binder; closure: Closure }
	| { type: "Neutral"; kind: Neutral; value: Value }
	| { type: "Bubble"; meta: number; ann: Value; values: Value[]; identity: Value; payload: Value }
	| { type: "Reset"; value: Value; handling: Handling }
	| { type: "Modal"; value: Value; modalities: Modalities }
	| ({ type: "External"; name: string; args: Value[] } & Foreign)
	/**
	 * A value kept together with the reference it came from. `folded` is the reference as
	 * written — a top-level definition name, or an application tree rooted at one — and
	 * `unfolded` is what that reference evaluates to. Both denote the same value; they differ
	 * only in how much δ-reduction has happened.
	 *
	 * Made when a definition is referenced, so that unification can see `Option Num` rather
	 * than the variant row it unfolds to, and so that solutions, displays and errors read back
	 * with the user's names. Forcing stops at it, as at a seal; viewing sees through it, and
	 * quotation emits `folded`.
	 *
	 * Not a neutral: a neutral kind says why a value cannot step, and this one can — unfolding
	 * is the step. Its reduction status is that of `unfolded`.
	 */
	| { type: "Glued"; folded: Value; unfolded: Value }
	| {
			type: "Existential";
			variable: string;
			annotation: Value;
			assumptions: ReadonlyMap<Extract<Variable, { type: "Bound" }>, Value>;
			body: {
				ctx: EB.Context;
				value: Value;
			};
	  };

export type Row = R.Row<Value, Variable>;
export type TaggedParts = { label: string; payload: Value };
export type Neutral = "Symbolic" | "Sealed" | "Blocked";

/** Which face readback emits for glue: the reference as written, or what definitions compute. */
export type Unfolding = "none" | "definitions";

export type Binder =
	| { type: "Pi"; variable: string; annotation: Value; icit: Implicitness }
	| { type: "Psi"; variable: string; annotation: Value; requirement?: Value }
	| { type: "Phi"; variable: string; annotation: Value }
	| { type: "Lambda"; variable: string; annotation: Value; icit: Implicitness }
	| { type: "Mu"; variable: string; annotation: Value; source: string }
	| { type: "Sigma"; variable: string; annotation: Value }
	| { type: "SigmaV2"; variable: string; annotation: Value }
	| { type: "Nu"; variable: string; annotation: Value; mode: "strict" | "lazy"; labels: readonly string[]; scoped: EB.Row };

export type Variable =
	| { type: "Bound"; lvl: number }
	| { type: "Free"; name: string }
	| { type: "Label"; name: string }
	| { type: "Foreign"; name: string }
	| { type: "DepLabel"; name: string; lvl: number; annotation: Value }
	/** `lvl` is a level on the label stack (`ctx.local`), which is separate from the env. */
	| { type: "NuLabel"; name: string; lvl: number; annotation: Value }
	/**
	 * @see Unification.bind for the reason why we need to store the level
	 */
	| { type: "Meta"; val: number; lvl: number };

export type Closure =
	| { type: "Closure"; ctx: EB.Context; term: EB.Term }
	| { type: "PrimOp"; ctx: EB.Context; term: EB.Term; arity: number; compute: (...args: Value[]) => Value }
	| { type: "Continuation"; ctx: EB.Context; term: EB.Term; captured: EB.NF.Captured };

export type Parameter = Pick<Extract<Binder, { type: "Pi" }>, "type" | "icit"> | Pick<Extract<Binder, { type: "Psi" | "Phi" }>, "type">;
export type Telescope = readonly Parameter[];

export const Telescope = {
	/** Both implicit and explicit Π binders contribute to arity. Saturation accounts for the whole telescope. */
	arity: (t: Telescope) => t.filter(binder => binder.type === "Pi").length,
};

export const elimination = (p: Parameter): Elimination => (p.type === "Pi" ? p.icit : p.type);

export type Foreign = { binders: Telescope; compute?: (...args: Value[]) => Value };
export const Foreign = {
	explicit: (arity: number, compute?: Foreign["compute"]): Foreign => ({
		binders: Array.from({ length: arity }, (): Parameter => ({ type: "Pi", icit: "Explicit" })),
		compute,
	}),
};

export type Modalities = Modal.Annotations<Value>;

let currentId = 0;
const nextId = () => ++currentId;
export const resetId = () => {
	currentId = 0;
};
export function mk<T extends Constructor>(val: T): T & Pick<Value, typeof nf_tag | "id">;
export function mk(val: Constructor): Value {
	return { ...Types.make(nf_tag, val), id: nextId() };
}

export const Constructors = {
	Var: (variable: Variable): Value => mk({ type: "Var", variable }),
	Pi: (variable: string, icit: Implicitness, annotation: Value, closure: Closure) =>
		mk({
			type: "Abs" as const,
			binder: { type: "Pi" as const, variable, icit, annotation },
			closure,
		}),
	Psi: (variable: string, requirement: Value | undefined, closure: Closure) =>
		mk({ type: "Abs" as const, binder: { type: "Psi", variable, annotation: State, requirement }, closure }),
	Phi: (variable: string, annotation: Value, closure: Closure) => mk({ type: "Abs" as const, binder: { type: "Phi", variable, annotation }, closure }),
	Sigma: (variable: string, annotation: Value, closure: Closure) => mk({ type: "Abs" as const, binder: { type: "Sigma", variable, annotation }, closure }),
	SigmaV2: (variable: string, annotation: Value, closure: Closure) => mk({ type: "Abs" as const, binder: { type: "SigmaV2", variable, annotation }, closure }),
	Nu: (
		{ variable, mode, labels, scoped, annotation }: Pick<Extract<Binder, { type: "Nu" }>, "variable" | "mode" | "labels" | "scoped" | "annotation">,
		closure: Closure,
	) =>
		mk({
			type: "Abs" as const,
			binder: { type: "Nu", variable, mode, labels, scoped, annotation },
			closure,
		}),
	Mu: (variable: string, source: string, annotation: Value, closure: Closure): Value =>
		mk({
			type: "Abs" as const,
			binder: { type: "Mu", variable, annotation, source },
			closure,
		}),
	Exists: (
		variable: string,
		annotation: Value,
		body: { ctx: EB.Context; value: Value },
		assumptions: ReadonlyMap<Extract<Variable, { type: "Bound" }>, Value> = new Map(),
	): Value =>
		mk({
			type: "Existential",
			variable,
			annotation,
			body,
			assumptions,
		}),
	Lambda: (variable: string, icit: Implicitness, closure: Closure, annotation: Value): Value =>
		mk({
			type: "Abs" as const,
			binder: { type: "Lambda" as const, variable, icit, annotation },
			closure,
		}),
	Rigid: (lvl: number): Value =>
		mk({
			type: "Neutral",
			kind: "Symbolic",
			value: Constructors.Var({ type: "Bound", lvl }),
		}),
	Flex: (variable: Extract<Variable, { type: "Meta" }>): Value =>
		mk({
			type: "Neutral",
			kind: "Symbolic",
			value: Constructors.Var(variable),
		}),
	Lit: (value: Literal) =>
		mk({
			type: "Lit" as const,
			value,
		}),
	Atom: (value: string) => mk(Constructors.Lit(Lit.Atom(value))),
	Neutral: (kind: Neutral, value: Value) =>
		mk({
			type: "Neutral" as const,
			kind,
			value,
		}),
	Bubble: (meta: number, ann: Value, values: Value[], identity: Value, payload: Value): Extract<Value, { type: "Bubble" }> =>
		mk({ type: "Bubble", meta, ann, values, identity, payload }),
	Reset: (value: Value, handling: Handling): Value => mk({ type: "Reset", value, handling }),
	App: (func: Value, arg: Value, icit: Elimination) =>
		mk({
			type: "App" as const,
			func,
			arg,
			icit,
		}),
	Indexed: (index: Value, value: Value, strategy: Value): Value => {
		const indexed = Constructors.App(Constructors.Var({ type: "Foreign", name: "Indexed" }), index, "Explicit");
		const valued = Constructors.App(indexed, value, "Explicit");
		return Constructors.Neutral("Sealed", Constructors.App(valued, strategy, "Implicit"));
	},
	Closure: (ctx: EB.Context, term: EB.Term): Closure => ({ type: "Closure", ctx, term }),
	Primop: (ctx: EB.Context, term: EB.Term, arity: number, compute: (...args: Value[]) => Value): Closure => ({ type: "PrimOp", ctx, term, arity, compute }),

	Row: (row: Row): Value => mk({ type: "Row", row }),
	Extension: (label: string, value: Value, row: Row): Row => R.Constructors.Extension(label, value, row),

	Schema: (row: Row): Value => Constructors.Neutral("Sealed", Constructors.App(Constructors.Lit(Lit.Atom("Schema")), Constructors.Row(row), "Explicit")),
	Variant: (row: Row): Value => Constructors.Neutral("Sealed", Constructors.App(Constructors.Lit(Lit.Atom("Variant")), Constructors.Row(row), "Explicit")),
	Struct: (row: Row): Value => Constructors.Neutral("Sealed", Constructors.App(Constructors.Lit(Lit.Atom("Struct")), Constructors.Row(row), "Explicit")),
	Tagged: (tag: string, payload: Value): Value =>
		Constructors.Struct(Constructors.Extension("__tag", Constructors.Lit(Lit.Atom(tag)), Constructors.Extension("payload", payload, R.Constructors.Empty()))),
	Array: (row: Row): Value => Constructors.Neutral("Sealed", Constructors.App(Constructors.Lit(Lit.Atom("Array")), Constructors.Row(row), "Explicit")),

	Proj: (base: Value, label: string): Value => mk({ type: "Proj", base, label }),
	Match: (closure: Closure, scrutinee: Value): Value => mk({ type: "Match", closure, scrutinee }),
	Inj: (base: Value, label: string, injected: Value): Value => mk({ type: "Inj", base, label, injected }),
	StuckMatch: (closure: Closure, scrutinee: Value): Value => Constructors.Neutral("Blocked", Constructors.Match(closure, scrutinee)),
	StuckProj: (base: Value, label: string): Value => Constructors.Neutral("Blocked", Constructors.Proj(base, label)),
	DepLabel: (name: string, lvl: number, annotation: Value): Value =>
		Constructors.Neutral("Symbolic", Constructors.Var({ type: "DepLabel", name, lvl, annotation })),
	NuLabel: (name: string, lvl: number, annotation: Value): Value =>
		Constructors.Neutral("Symbolic", Constructors.Var({ type: "NuLabel", name, lvl, annotation })),
	StuckInj: (base: Value, label: string, injected: Value): Value => Constructors.Neutral("Blocked", Constructors.Inj(base, label, injected)),
	Modal: (value: Value, modalities: Modalities): Value =>
		mk({
			type: "Modal",
			value,
			modalities,
		}),
	External: (name: string, { binders, compute }: Foreign, args: Value[] = []) => mk({ type: "External" as const, name, binders, compute, args }),
	Glued: (folded: Value, unfolded: Value): Value => mk({ type: "Glued", folded, unfolded }),
};

export type External = Extract<Value, { type: "External" }>;
export const External = {
	operands: ({ args, binders }: External) => args.filter((_, i) => binders[i].type === "Pi"),
	saturated: ({ args, binders }: External, supplied = 0) => args.length + supplied >= binders.length,
};

export const Type: Value = mk({
	type: "Lit",
	value: { type: "Atom", value: "Type" },
});

export const Row: Value = mk({
	type: "Lit",
	value: { type: "Atom", value: "Row" },
});

/*
 * Fills a row slot whose only purpose is to carry a field name: the entries of a Sigma
 * annotation, which exists so sibling labels resolve, and the shape used to match a lazy record's
 * fields. Such an entry carries no information and nothing may read it. The value is deliberately
 * conspicuous, so a check that does read one fails visibly.
 */
export const Irrelevant: Value = mk({
	type: "Lit",
	value: { type: "Atom", value: "Irrelevant" },
});

export const Indexed: Value = mk({
	type: "Var",
	variable: { type: "Foreign", name: "Indexed" },
});

export const Any = mk({
	type: "Lit",
	value: { type: "Atom", value: "Any" },
});

const tagged = (row: Row): TaggedParts | undefined => {
	const tag = R.lookup(row, "__tag");
	const payload = R.lookup(row, "payload");
	return match(tag)
		.with({ type: "Lit", value: { type: "Atom" } }, tag => (payload ? { label: tag.value.value, payload } : undefined))
		.otherwise(() => undefined);
};

const TaggedRow = (row: Row): row is Row => !!tagged(row);

export const Patterns = {
	Existential: { type: "Existential" } as const,
	Bubble: { type: "Bubble" } as const,
	Reset: { type: "Reset" } as const,
	Var: { type: "Var" } as const,
	Rigid: { type: "Var", variable: { type: "Bound" } } as const,
	Flex: { type: "Var", variable: { type: "Meta" } } as const,
	Free: { type: "Var", variable: { type: "Free" } } as const,
	Foreign: { type: "Var", variable: { type: "Foreign" } } as const,
	Label: { type: "Var", variable: { type: "Label" } } as const,
	DepLabel: { type: "Var", variable: { type: "DepLabel" } } as const,
	NuLabel: { type: "Var", variable: { type: "NuLabel" } } as const,

	Lit: { type: "Lit" } as const,
	Atom: { type: "Lit", value: { type: "Atom" } } as const,
	Type: { type: "Lit", value: { type: "Atom", value: "Type" } } as const,
	Unit: { type: "Lit", value: { type: "Atom", value: "Unit" } } as const,
	Any: { type: "Lit", value: { type: "Atom", value: "Any" } } as const,
	Neutral: { type: "Neutral" } as const,
	Symbolic: { type: "Neutral", kind: "Symbolic" } as const,
	Sealed: { type: "Neutral", kind: "Sealed" } as const,
	Blocked: { type: "Neutral", kind: "Blocked" } as const,
	Unresolved: { type: "Neutral", kind: P.union("Symbolic", "Blocked") } as const,

	Effect: { type: "App", icit: "Explicit", func: { type: "App", icit: "Explicit", func: { type: "Lit", value: { type: "Atom", value: "Effect" } } } } as const,
	Variant: { type: "App", func: { type: "Lit", value: { type: "Atom", value: "Variant" } }, arg: { type: "Row" } } as const,
	Schema: { type: "App", func: { type: "Lit", value: { type: "Atom", value: "Schema" } }, arg: { type: "Row" } } as const,
	Struct: { type: "App", func: { type: "Lit", value: { type: "Atom", value: "Struct" } }, arg: { type: "Row" } } as const,
	Tagged: {
		type: "App",
		func: { type: "Lit", value: { type: "Atom", value: "Struct" } },
		arg: { type: "Row", row: P.when(TaggedRow) },
	} as const,
	Array: { type: "App", func: { type: "Lit", value: { type: "Atom", value: "Array" } }, arg: { type: "Row" } } as const,

	Proj: { type: "Proj" } as const,
	Match: { type: "Match" } as const,
	Inj: { type: "Inj" } as const,
	StuckMatch: { type: "Neutral", kind: "Blocked", value: { type: "Match" } } as const,
	StuckProj: { type: "Neutral", kind: "Blocked", value: { type: "Proj" } } as const,
	StuckApp: { type: "Neutral", kind: "Blocked", value: { type: "App" } } as const,
	StuckInj: { type: "Neutral", kind: "Blocked", value: { type: "Inj" } } as const,

	App: { type: "App" } as const,
	Psi: { type: "Abs", binder: { type: "Psi" } } as const,
	Phi: { type: "Abs", binder: { type: "Phi" } } as const,
	Pi: { type: "Abs", binder: { type: "Pi" } } as const,
	ImplicitPi: { type: "Abs", binder: { type: "Pi", icit: "Implicit" } } as const,
	Sigma: { type: "Abs", binder: { type: "Sigma" } } as const,
	SigmaV2: { type: "Abs", binder: { type: "SigmaV2" } } as const,
	Lambda: { type: "Abs", binder: { type: "Lambda" } } as const,
	Mu: { type: "Abs", binder: { type: "Mu" } } as const,
	Nu: { type: "Abs", binder: { type: "Nu" } } as const,
	Row: { type: "Row" } as const,
	Irrelevant: { type: "Lit", value: { type: "Atom", value: "Irrelevant" } } as const,
	Modal: { type: "Modal" } as const,

	Recursive: {
		type: "App",
		func: {
			type: "Abs",
			binder: { type: "Mu" },
		},
	} as const,

	Indexed: {
		type: "App",
		icit: "Implicit",
		func: {
			type: "App",
			func: {
				type: "App",
				func: {
					type: "Var",
					variable: { type: "Foreign", name: "Indexed" },
				},
			},
		},
	} as const,

	HashMap: {
		type: "App",
		icit: "Implicit",
		func: {
			type: "App",
			func: {
				type: "App",
				func: {
					type: "Var",
					variable: { type: "Foreign", name: "Indexed" },
				},
				arg: { type: "Lit", value: { type: "Atom", value: "String" } },
			},
		},
	} as const,

	External: { type: "External" } as const,
	Glued: { type: "Glued" } as const,
};

export const TaggedValue = {
	extract: tagged,
} as const;

export const State: Value = Constructors.Atom("State");
