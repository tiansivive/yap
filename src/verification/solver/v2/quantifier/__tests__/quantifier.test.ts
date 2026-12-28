import * as E from "fp-ts/Either";
import { describe, expect, it } from "vitest";
import { Build } from "../../../ivl/build";
import * as DSL from "../../../ivl/dsl";
import type { IVL } from "../../../ivl/types";
import * as Core from "../../core";
import * as EUF from "../../euf";
import { prepare } from "../../formulas/prepare";
import * as EMatch from "../ematch";
import * as MBQI from "../mbqi";
import { State } from "../model";
import * as Triggers from "../triggers";

const TEST_LITERAL = 7;
const IMPOSSIBLE_BOUND = 10;

describe("v2 quantifier triggers", () => {
	it("extracts annotated trigger applications from forall formulas", () => {
		const fx = Build.app("f", [DSL.x], Build.Int);
		const formula = DSL.forall([{ name: "x", sort: Build.Int }], DSL.eq(fx, DSL.x), "test-forall", [{ terms: [fx] }]);
		const infos = Triggers.extract(formula);

		expect(infos).toHaveLength(1);
		expect(infos[0].triggers).toHaveLength(1);
		expect(infos[0].triggers[0].terms).toHaveLength(1);
	});

	it("extracts quantifiers nested under conjunction", () => {
		const fx = Build.app("f", [DSL.x], Build.Int);
		const gy = Build.app("g", [DSL.y], Build.Int);
		const qx = DSL.forall([{ name: "x", sort: Build.Int }], DSL.eq(fx, DSL.x), "qx", [{ terms: [fx] }]);
		const qy = DSL.forall([{ name: "y", sort: Build.Int }], DSL.eq(gy, DSL.y), "qy", [{ terms: [gy] }]);

		expect(Triggers.extract(DSL.and(qx, qy))).toHaveLength(2);
	});
});

describe("v2 E-matching", () => {
	it("matches a known function application in the arena", () => {
		const fa = EUF.Intern.term(EUF.Intern.empty, Build.app("f", [Build.const_("a", Build.Int)], Build.Int));
		const trigger = Build.app("f", [DSL.x], Build.Int);

		const [result] = run(EMatch.multi([trigger]), withArena(fa.state));

		expect(result.substitutions.length).toBeGreaterThan(0);
	});
});

describe("v2 E-matching rounds", () => {
	it("matches the prepared trigger and finds the instantiated body in the atom table", () => {
		const sum = DSL.add(DSL.int(2), DSL.int(3));
		const trigger = Build.app("f", [DSL.x, sum], Build.Int);
		const body = DSL.eq(Build.app("g", [DSL.x, sum], Build.Int), DSL.int(0));
		const formula = DSL.forall([{ name: "x", sort: Build.Int }], body, undefined, [{ terms: [trigger] }]);
		const quantifiers = EMatch.create(prepare(formula));

		const a = Build.const_("a", Build.Int);
		const arena = EUF.Intern.term(EUF.Intern.empty, Build.app("f", [a, DSL.int(5)], Build.Int));
		const encoding = CNF.withAtom(TEST_LITERAL, "=", [Build.app("g", [a, DSL.int(5)], Build.Int), DSL.int(0)]);
		const [result] = run(EMatch.round(), withArena(arena.state, quantifiers, encoding));

		expect(result.lemmas.map(lemma => lemma.clause.literals)).toEqual([[TEST_LITERAL]]);
	});

	it("generates a lemma from an E-matching substitution", () => {
		const fx = Build.app("f", [DSL.x], Build.Int);
		const f_a = Build.app("f", [Build.const_("a", Build.Int)], Build.Int);
		const fa = EUF.Intern.term(EUF.Intern.empty, f_a);
		const [result, state] = run(
			EMatch.round(),
			withArena(
				fa.state,
				State.from(Triggers.extract(DSL.forall([{ name: "x", sort: Build.Int }], DSL.neq(fx, DSL.int(1)), "forall_f_neq_1", [{ terms: [fx] }]))),
				CNF.withAtom(TEST_LITERAL, "!=", [f_a, DSL.int(1)]),
			),
		);

		expect(result.lemmas).toHaveLength(1);
		expect(result.lemmas[0].clause.origin).toBe("quantifier:forall_f_neq_1:gen0");
		expect(result.lemmas[0].source.tag).toBe("ematch");
		expect(state.quantifiers.generation).toBe(1);
	});
});

describe("v2 MBQI", () => {
	it.each([
		["0.3", "tautology"],
		["0.4", "contradiction"],
	])("classifies 0.2 + 0.1 = %s as a %s", (expected, classification) => {
		const x = Build.var_("x", Build.Real);
		const sum = Build.arith("+", x, Build.num("0.1", Build.Real), Build.Real);
		const body = DSL.implies(DSL.eq(x, Build.num("0.2", Build.Real)), DSL.eq(sum, Build.num(expected, Build.Real)));
		const formula = DSL.forall([{ name: "x", sort: Build.Real }], body);
		const [result] = run(MBQI.round(), withArena(EUF.Intern.empty, State.from(Triggers.extract(formula))));

		const instance = result.instantiations.find(i => i.substitution.get("x") === "0.2");
		expect(instance?.simplification.tag).toBe(classification);
	});

	it("keeps integer witnesses integral when real literals share a quantified body", () => {
		const n = Build.var_("n", Build.Int);
		const r = Build.var_("r", Build.Real);
		const body = DSL.implies(DSL.eq(r, Build.num("0.5", Build.Real)), DSL.neq(DSL.mul(DSL.int(2), n), DSL.int(1)));
		const formula = DSL.forall(
			[
				{ name: "n", sort: Build.Int },
				{ name: "r", sort: Build.Real },
			],
			body,
		);
		const [result] = run(MBQI.round(), withArena(EUF.Intern.empty, State.from(Triggers.extract(formula))));

		expect(result.lemmas).toEqual([]);
		expect(result.instantiations.some(i => i.substitution.get("n") === "1" && i.substitution.get("r") === "0.5")).toBe(true);
		expect(result.instantiations.some(i => i.substitution.get("n") === "0.5")).toBe(false);
	});

	it("detects triggerless arithmetic contradiction from body constants", () => {
		const v = Build.var_("v", Build.Real);
		const formula = DSL.forall(
			[{ name: "v", sort: Build.Real }],
			DSL.implies(DSL.eq(v, DSL.int(1)), DSL.gt(v, DSL.int(IMPOSSIBLE_BOUND))),
			"arithmetic_forall",
		);
		const [result] = run(MBQI.round(), withArena(EUF.Intern.empty, State.from(Triggers.extract(formula))));

		expect(result.lemmas.some(lemma => lemma.clause.literals.length === 0)).toBe(true);
		expect(result.instantiations.some(i => i.simplification.tag === "contradiction")).toBe(true);
	});
});

const run = <A>(ma: Core.G<A>, state: Core.State): [A, Core.State] => {
	const [collector, next] = Core.run(
		Core.Do(function* () {
			return yield* ma;
		}),
		Core.Env.default,
		state,
	);
	return [
		E.getOrElseW((err: Core.Err) => {
			throw new Error(err.cause.tag);
		})(collector.result),
		next,
	];
};

const withArena = (arena: EUF.Arena.State, quantifiers = State.empty, encoding = Core.State.initial.encoding): Core.State => ({
	...Core.State.initial,
	arena,
	theories: { ...Core.State.initial.theories, euf: EUF.CC.init(arena) },
	quantifiers,
	encoding,
});

const CNF = {
	withAtom: (literal: number, op: IVL.AtomOp, args: [IVL.Term, IVL.Term]) => ({
		...Core.State.initial.encoding,
		keyIndex: new Map([["test", literal]]),
		atoms: new Map([[literal, { op, args }]]),
	}),
};
