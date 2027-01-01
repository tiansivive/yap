import { match } from "ts-pattern";

import type * as Horn from "./horn";
import { Build } from "./solver/ivl/build";
import * as Gamma from "./solver/ivl/context";
import { Patterns } from "./solver/ivl/patterns";
import type { IVL } from "./solver/ivl/types";
import { Solver, type Model } from "./solver/v2/solver";

export type Validity = { tag: "valid" } | { tag: "invalid"; model: Model } | { tag: "unknown"; reason: string };

export const Validity = {
	check: (formula: IVL.Formula, assignment?: Horn.Assignment, context = Gamma.empty): Validity => {
		const premises = context.premises.map(p => p.formula);
		return prove(context, premises, formula, assignment);
	},

	display: (validity: Validity): string =>
		match(validity)
			.with({ tag: "valid" }, () => "valid")
			.with({ tag: "invalid" }, () => "invalid")
			.with({ tag: "unknown" }, ({ reason }) => `unknown: ${reason}`)
			.exhaustive(),
};

const prove = (context: Gamma.Context, assumptions: readonly IVL.Formula[], formula: IVL.Formula, assignment?: Horn.Assignment): Validity =>
	match(formula)
		.with(Patterns.Formula.And, ({ values }) => combine(values.map(f => prove(context, assumptions, f, assignment))))
		.with(Patterns.Formula.Forall, ({ body }) => proveGuarded(context, assumptions, body, assignment))
		.when(
			goal => Gamma.assumes(context, goal),
			() => ({ tag: "valid" }) as const,
		)
		.otherwise(goal => discharge(assumptions, goal, assignment));

const proveGuarded = (context: Gamma.Context, assumptions: readonly IVL.Formula[], formula: IVL.Formula, assignment?: Horn.Assignment): Validity =>
	match(formula)
		.with(Patterns.Formula.Implies, ({ left, right }) => proveGuarded(context, assumptions.concat(left), right, assignment))
		.otherwise(goal => prove(context, assumptions, goal, assignment));

const combine = (results: readonly Validity[]): Validity =>
	match(results.find(r => r.tag === "invalid"))
		.with({ tag: "invalid" }, r => r)
		.otherwise(() =>
			match(results.find(r => r.tag === "unknown"))
				.with({ tag: "unknown" }, r => r)
				.otherwise(() => ({ tag: "valid" })),
		);

const discharge = (assumptions: readonly IVL.Formula[], goal: IVL.Formula, assignment?: Horn.Assignment): Validity =>
	match(Solver.check(Build.and(...assumptions, Build.not(goal)), assignment))
		.with({ tag: "unsat" }, () => ({ tag: "valid" }) satisfies Validity)
		.with({ tag: "sat" }, ({ model }) => ({ tag: "invalid", model }) satisfies Validity)
		.with({ tag: "unknown" }, ({ reason }) => ({ tag: "unknown", reason }) satisfies Validity)
		.exhaustive();
