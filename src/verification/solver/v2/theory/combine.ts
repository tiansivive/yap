import { match } from "ts-pattern";
import { Build } from "../../ivl/build";
import { Patterns } from "../../ivl/patterns";
import type { IVL } from "../../ivl/types";
import { CNF, type State } from "../encoding";
import * as Keys from "../encoding/keys";
import type { State as TheoryState } from "./orchestrate";

/* CDCL chooses an arrangement of the shared terms. Both theories check the same signed literals. */
export const combine = (encoding: State): State =>
	shared(encoding).reduce((state, a, i, terms) => terms.slice(0, i).reduce((s, b) => equality(s, a, b), state), encoding);

const equality = (state: State, a: IVL.Term, b: IVL.Term): State => {
	if (Build.sortOf(a).tag !== Build.sortOf(b).tag) {
		return state;
	}
	const known = (x: IVL.Term, y: IVL.Term) => state.keyIndex.has(Keys.atom("=", [x, y])) || state.keyIndex.has(Keys.atom("!=", [x, y]));
	return known(a, b) || known(b, a) ? state : CNF.atom(state, "=", [a, b]).state;
};

const shared = (encoding: State): IVL.Term[] => {
	const uses = [...encoding.atoms.values()].flatMap(({ args }) => args.flatMap(t => visit(t, numeric(t) ? "arithmetic" : "euf")));
	const terms = (theory: Theory) => new Map(uses.filter(u => u.owner === theory || u.context === theory).map(({ term }) => [Keys.typed(term), term]));
	const arithmetic = terms("arithmetic");
	return [...terms("euf")].filter(([key]) => arithmetic.has(key)).map(([, term]) => term);
};

type Theory = keyof TheoryState;
type Use = { term: IVL.Term; owner: Theory; context: Theory };

const numeric = (term: IVL.Term) =>
	match(Build.sortOf(term))
		.with(Patterns.Sort.Int, Patterns.Sort.Real, () => true)
		.otherwise(() => false);

const visit = (term: IVL.Term, context: Theory): Use[] => {
	const { owner, children } = match(term)
		.with(Patterns.Term.App, ({ head, args }) => ({ owner: "euf" as const, children: [head, ...args] }))
		.with(Patterns.Term.Arith, ({ args }) => ({ owner: "arithmetic" as const, children: args }))
		.with(Patterns.Term.Num, () => ({ owner: "arithmetic" as const, children: [] }))
		.otherwise(() => ({ owner: context, children: [] }));
	const nested = children.flatMap(child => visit(child, owner));
	return numeric(term) ? [{ term, owner, context }, ...nested] : nested;
};
