// Stable keys for v2 CNF atom deduplication.
// IVL = Intermediate Verification Language.
// https://github.com/tiansivive/z-yap/blob/main/zettels/tseitin-cnf.md

import { match } from "ts-pattern";
import { Build } from "../../ivl/build";
import type { IVL } from "../../ivl/types";
import { Patterns } from "../../ivl/patterns";

export const atom = (op: IVL.AtomOp, args: [IVL.Term, IVL.Term]): string => `(${op} ${typed(args[0])} ${typed(args[1])})`;

export const typed = (value: IVL.Term): string => `${Build.sortOf(value).tag}:${term(value)}`;

export const term = (value: IVL.Term): string =>
	match(value)
		.with({ tag: "Var" }, ({ name }) => name)
		.with({ tag: "Const" }, ({ name }) => name)
		.with({ tag: "Num" }, ({ value }) => value)
		.with({ tag: "Bool" }, ({ value }) => String(value))
		.with({ tag: "Str" }, ({ value }) => `"${value}"`)
		.with({ tag: "App" }, ({ head, args }) => `(${term(head)} ${args.map(term).join(" ")})`)
		.with({ tag: "Arith" }, ({ op, args }) => `(${op} ${term(args[0])} ${term(args[1])})`)
		.with({ tag: "Row" }, ({ row }) => `(row ${rows(row)})`)
		.with(Patterns.Term.Modal, Patterns.Term.Prop, Patterns.Term.Hole, term => {
			throw new Error(`Formula normalization must eliminate ${term.tag} before term encoding`);
		})
		.exhaustive();

const rows = (row: IVL.RowTerm): string =>
	match(row)
		.with({ tag: "Empty" }, () => "()")
		.with({ tag: "Var" }, ({ name }) => name)
		.with({ tag: "Extend" }, ({ label, value, rest }) => `(${label} ${term(value)} ${rows(rest)})`)
		.exhaustive();
