// Congruence closure for v2 EUF: maintains equality classes over interned terms.
// CC = Congruence Closure; EUF = Equality with Uninterpreted Functions.
// https://github.com/tiansivive/z-yap/blob/main/zettels/congruence-closure.md

import * as E from "fp-ts/Either";
import type { Either } from "fp-ts/lib/Either";
import { groupBy } from "fp-ts/ReadonlyNonEmptyArray";
import { match, P } from "ts-pattern";
import { type Clause, type Conflict, type Literal, Literal as Lit } from "../cdcl/model";
import type { Arena, Enode } from "./intern";

export const CC = {
	empty: {
		uf: new Map(),
		parents: new Map(),
		mergeLog: [],
		registry: new Map(),
		active: new Set(),
		conclusions: [],
		stack: [],
	} satisfies CC.State,

	init: (arena: Arena.State): CC.State => ({
		...CC.empty,
		uf: new Map([...arena.nodes.keys()].map(id => [id, { parent: id, rank: 0 }])),
		parents: Parents.from(arena),
	}),

	register: (state: CC.State, literal: Literal, equality: Equality): CC.State => ({
		...state,
		registry: new Map([...state.registry, [literal, equality]]),
	}),

	merge: (state: CC.State, arena: Arena.State, a: Enode.Id, b: Enode.Id, reason: Literal): CC.Check => merge(state, arena, { tag: "merge", a, b, reason }),

	assert: (state: CC.State, arena: Arena.State, literal: Literal): CC.Check =>
		match(state.registry.get(literal))
			.with(undefined, () => E.right({ state, propagations: [] }))
			.otherwise(equality =>
				match(equality.positive)
					.with(true, () =>
						E.Functor.map(CC.merge(state, arena, equality.a, equality.b, literal), update => ({ ...update, state: Active.add(update.state, literal) })),
					)
					.with(false, () =>
						match(equivalent(state, equality.a, equality.b))
							.with(true, () => E.left({ clause: ConflictClause.from(literal, CC.explain(state, equality.a, equality.b)) }))
							.with(false, () => E.right({ state: Active.add(state, literal), propagations: [] }))
							.exhaustive(),
					)
					.exhaustive(),
			),

	check: (state: CC.State): CC.Check =>
		match(Disequality.find(state))
			.with(undefined, () => E.right({ state: { ...state, conclusions: [] }, propagations: state.conclusions }))
			.otherwise(({ literal, equality }) => E.left({ clause: ConflictClause.from(literal, CC.explain(state, equality.a, equality.b)) })),

	push: (state: CC.State): CC.State => ({
		...state,
		stack: [...state.stack, { uf: state.uf, mergeLog: state.mergeLog, active: state.active }],
	}),

	pop: (state: CC.State): CC.State =>
		match(state.stack[state.stack.length - 1])
			.with(P.nullish, () => state)
			.otherwise(snapshot => ({
				...state,
				uf: snapshot.uf,
				mergeLog: snapshot.mergeLog,
				active: snapshot.active,
				stack: state.stack.slice(0, -1),
			})),

	find: (state: CC.State, id: Enode.Id): Enode.Id =>
		match(state.uf.get(id))
			.with(undefined, () => id)
			.otherwise(entry =>
				match(entry.parent === id)
					.with(true, () => id)
					.with(false, () => CC.find(state, entry.parent))
					.exhaustive(),
			),

	explain: (state: CC.State, a: Enode.Id, b: Enode.Id): readonly Literal[] =>
		match(equivalent(state, a, b))
			.with(false, () => [])
			.with(true, () => Proof.explain(state.mergeLog, { a, b }))
			.exhaustive(),
};

export namespace CC {
	export type Snapshot = {
		readonly uf: Map<Enode.Id, UF.Entry>;
		readonly mergeLog: readonly Merge.Reason[];
		readonly active: ReadonlySet<Literal>;
	};

	export type State = {
		readonly uf: Map<Enode.Id, UF.Entry>;
		readonly parents: Map<Enode.Id, Set<Enode.Id>>;
		readonly mergeLog: readonly Merge.Reason[];
		readonly registry: Map<Literal, Equality>;
		readonly active: ReadonlySet<Literal>;
		readonly conclusions: readonly Propagation[];
		readonly stack: readonly Snapshot[];
	};

	export type Update = {
		readonly state: State;
		readonly propagations: readonly Propagation[];
	};

	export type Check = Either<Conflict, Update>;
}

export namespace UF {
	export type Entry = {
		readonly parent: Enode.Id;
		readonly rank: number;
	};
}

export type Equality = {
	readonly a: Enode.Id;
	readonly b: Enode.Id;
	readonly positive: boolean;
};

export namespace Merge {
	export type Pair = { readonly a: Enode.Id; readonly b: Enode.Id };
	export type Reason = Pair & ({ readonly tag: "merge"; readonly reason: Literal } | { readonly tag: "congruence"; readonly children: readonly Pair[] });
}

export type Propagation = {
	readonly literals: readonly Literal[];
	readonly justification: readonly Literal[];
};

export namespace Event {
	export type T =
		| { tag: "active"; literal: Literal }
		| Merge.Reason
		| { tag: "skip"; root: Enode.Id }
		| { tag: "conflict"; clause: Clause.T }
		| { tag: "scan"; literal: Literal; equal: boolean };
}

export type Event = Event.T;

export const Events = {
	assert: (before: CC.State, after: CC.State, literal: Literal): Event.T[] =>
		match(before.registry.get(literal))
			.with(undefined, () => [])
			.otherwise(equality => [
				{ tag: "active", literal },
				...match(equality.positive)
					.with(true, () => Events.equality(before, after, equality))
					.with(false, () => [{ tag: "scan" as const, literal, equal: equivalent(before, equality.a, equality.b) }])
					.exhaustive(),
			]),

	check: (state: CC.State): Event.T[] =>
		[...state.active]
			.map(literal => ({ literal, equality: state.registry.get(literal) }))
			.filter((entry): entry is { literal: Literal; equality: Equality } => entry.equality !== undefined && !entry.equality.positive)
			.map(({ literal, equality }) => ({ tag: "scan", literal, equal: equivalent(state, equality.a, equality.b) })),

	conflict: (clause: Clause.T): Event.T => ({ tag: "conflict", clause }),

	equality: (before: CC.State, after: CC.State, equality: Equality): Event.T[] => {
		const added = after.mergeLog.slice(before.mergeLog.length);
		return match(added)
			.with([], () => [{ tag: "skip" as const, root: CC.find(before, equality.a) }])
			.otherwise(events => events);
	},
};

const merge = (state: CC.State, arena: Arena.State, edge: Merge.Reason): CC.Check => {
	const rootA = CC.find(state, edge.a);
	const rootB = CC.find(state, edge.b);

	return match(rootA === rootB)
		.with(true, () => E.right({ state, propagations: [] }))
		.with(false, () => {
			const entryA = Entry.from(rootA, state.uf.get(rootA));
			const entryB = Entry.from(rootB, state.uf.get(rootB));
			const choice = Entry.choose(rootA, entryA, rootB, entryB);
			const next = {
				...state,
				uf: Entry.link(state.uf, choice.winner, choice.loser, entryA.rank === entryB.rank),
				parents: Parents.merge(state.parents, choice.winner, choice.loser),
				mergeLog: [...state.mergeLog, edge],
			};

			return Parents.pairs(state.parents, choice.winner, choice.loser).reduce<CC.Check>(
				(acc, pair) =>
					E.Monad.chain(acc, right =>
						match(Congruence.reason(right.state, arena, pair.left, pair.right))
							.with(undefined, () => E.right(right))
							.otherwise(reason => merge(right.state, arena, reason)),
					),
				E.right({ state: next, propagations: [] }),
			);
		})
		.exhaustive();
};

const equivalent = (state: CC.State, a: Enode.Id, b: Enode.Id): boolean => CC.find(state, a) === CC.find(state, b);

const Entry = {
	from: (id: Enode.Id, entry: UF.Entry | undefined): UF.Entry => entry ?? { parent: id, rank: 0 },

	choose: (rootA: Enode.Id, entryA: UF.Entry, rootB: Enode.Id, entryB: UF.Entry): { winner: Enode.Id; loser: Enode.Id } =>
		entryA.rank >= entryB.rank ? { winner: rootA, loser: rootB } : { winner: rootB, loser: rootA },

	link: (uf: Map<Enode.Id, UF.Entry>, winner: Enode.Id, loser: Enode.Id, bump: boolean): Map<Enode.Id, UF.Entry> => {
		const loserRank = Entry.from(loser, uf.get(loser)).rank;
		const winnerRank = Entry.from(winner, uf.get(winner)).rank;
		return new Map([...uf, [loser, { parent: winner, rank: loserRank }], [winner, { parent: winner, rank: bump ? winnerRank + 1 : winnerRank }]]);
	},
};

const Parents = {
	from: (arena: Arena.State): Map<Enode.Id, Set<Enode.Id>> =>
		[...arena.nodes.values()].reduce<Map<Enode.Id, Set<Enode.Id>>>(
			(acc, node) => node.args.reduce<Map<Enode.Id, Set<Enode.Id>>>((inner, arg) => Parents.add(inner, arg, node.id), acc),
			new Map([...arena.nodes.keys()].map(id => [id, new Set<Enode.Id>()])),
		),

	add: (parents: Map<Enode.Id, Set<Enode.Id>>, child: Enode.Id, parent: Enode.Id): Map<Enode.Id, Set<Enode.Id>> =>
		new Map([...parents, [child, new Set([...(parents.get(child) ?? new Set()), parent])]]),

	merge: (parents: Map<Enode.Id, Set<Enode.Id>>, winner: Enode.Id, loser: Enode.Id): Map<Enode.Id, Set<Enode.Id>> =>
		new Map([...parents, [winner, new Set([...(parents.get(winner) ?? new Set()), ...(parents.get(loser) ?? new Set())])]]),

	pairs: (parents: Map<Enode.Id, Set<Enode.Id>>, winner: Enode.Id, loser: Enode.Id): { left: Enode.Id; right: Enode.Id }[] =>
		[...(parents.get(winner) ?? new Set())].flatMap(left => [...(parents.get(loser) ?? new Set())].map(right => ({ left, right }))),
};

const Congruence = {
	reason: (state: CC.State, arena: Arena.State, a: Enode.Id, b: Enode.Id): Merge.Reason | undefined =>
		match({ left: arena.nodes.get(a), right: arena.nodes.get(b) })
			.with(
				{ left: P.nonNullable, right: P.nonNullable },
				({ left, right }) =>
					!equivalent(state, a, b) &&
					left.head === right.head &&
					left.args.length === right.args.length &&
					left.args.every((arg, index) => equivalent(state, arg, right.args[index])),
				({ left, right }) => ({
					tag: "congruence" as const,
					a,
					b,
					children: left.args.flatMap((arg, i) => (arg === right.args[i] ? [] : [{ a: arg, b: right.args[i] }])),
				}),
			)
			.otherwise(() => undefined),
};

/* Each successful merge joins two trees. The unique path between equal terms is their proof. */
const Proof = {
	explain: (log: readonly Merge.Reason[], goal: Merge.Pair): Literal[] => {
		const path = Proof.paths(log);
		/* Every child path predates its congruence edge, so one reverse pass expands shared proofs once. */
		const needed = log.reduceRight(
			(proof, edge) =>
				match([edge, proof.has(edge)] as const)
					.with([{ tag: "congruence" }, true], ([{ children }]) => new Set([...proof, ...children.flatMap(path)]))
					.otherwise(() => proof),
			new Set(path(goal)),
		);
		return Unique.literals(log.flatMap(edge => (edge.tag === "merge" && needed.has(edge) ? [edge.reason] : [])));
	},

	paths: (log: readonly Merge.Reason[]) => {
		type Step = { from: Enode.Id; to: Enode.Id; edge: Merge.Reason };
		const forest = groupBy((step: Step) => String(step.from))(
			log.flatMap(edge => [
				{ from: edge.a, to: edge.b, edge },
				{ from: edge.b, to: edge.a, edge },
			]),
		);
		const visit = (a: Enode.Id, b: Enode.Id, incoming?: Merge.Reason): Merge.Reason[] | undefined => {
			if (a === b) {
				return [];
			}
			return forest[a]?.reduce<Merge.Reason[] | undefined>((found, { to, edge }) => {
				if (found || edge === incoming) {
					return found;
				}
				const rest = visit(to, b, edge);
				return rest && [edge, ...rest];
			}, undefined);
		};
		return ({ a, b }: Merge.Pair) => {
			const path = visit(a, b);

			if (!path) {
				throw new Error(`Missing equality proof for ${a} and ${b}`);
			}
			return path;
		};
	},
};

const Disequality = {
	find: (state: CC.State): { literal: Literal; equality: Equality } | undefined =>
		[...state.active]
			.map(literal => ({ literal, equality: state.registry.get(literal) }))
			.filter((entry): entry is { literal: Literal; equality: Equality } => entry.equality !== undefined)
			.find(({ equality }) => !equality.positive && equivalent(state, equality.a, equality.b)),
};

const Active = {
	add: (state: CC.State, literal: Literal): CC.State => ({
		...state,
		active: new Set([...state.active, literal]),
	}),
};

const ConflictClause = {
	from: (literal: Literal, justification: readonly Literal[]): Clause.T => ({
		literals: Unique.literals([...justification, literal]).map(Lit.negate),
		origin: "euf:disequality-conflict",
	}),
};

const Unique = {
	literals: (literals: readonly Literal[]): Literal[] => [...new Set(literals)],
};
