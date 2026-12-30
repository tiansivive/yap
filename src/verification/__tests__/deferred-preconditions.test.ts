import assert from "node:assert";
import { isMatching } from "ts-pattern";
import { describe, expect, it } from "vitest";
import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Metas from "@yap/elaboration/shared/metas";
import { defaultContext } from "@yap/shared/lib/constants";
import * as Eff from "@yap/utils/effects";
import { elaborateModule } from "../../elaboration/__tests__/module";
import { run, VC } from "../V2/effects";
import { VerificationServiceV2 } from "../V2/service";
import * as Horn from "../horn";
import { Build, DSL } from "../solver/ivl";
import { guards } from "../solver/ivl/context";
import { Validity } from "../validity";
import { hole, simplify, solve, witness } from "./constraints";

const source = String.raw`
foreign Fetch: Effect String Num;
let fetch: (st |- key: String [| \v -> live st Fetch |]) -> Num = \key -> suspend @Fetch key;
let relay = \key -> fetch key;
let localRelay = \key -> { let unused: Num = unused; return fetch key; };
let declared: String -> Num = \key -> fetch key;
let withConfig: (get: String -> Num) -> Num = \get -> get "config";
`;

describe("Deferred verification constraints", () => {
	it("emits one clause per conjunct and retains each goal’s diagnostic origin", () => {
		const lower = DSL.gt(DSL.x, DSL.int(0));
		const upper = DSL.lt(DSL.x, DSL.int(10), "upper bound");
		const goal = Build.andWithOrigin([lower, upper], "range");
		const guard = DSL.gt(DSL.x, DSL.int(-1));
		const applied = hole(2, DSL.int(1));
		const { answer, constraints } = run(defaultContext, Metas.empty, function* () {
			const kappa = yield* EB.Liquid.hole(NF.Constructors.Atom("Num"));
			const premise = Build.and(hole(kappa.val, DSL.x), guard, applied);
			return yield* VC.extend([witness("x", premise)], VC.require(goal));
		});

		expect(answer).toBe(goal);
		expect(constraints.map(c => c.goal)).toEqual([{ ...lower, origin: "range" }, upper]);
		const [first, second] = constraints;
		expect(first.context).toBe(second.context);
		expect(first.context.assumptions).toMatchObject([{ param: { name: "x", sort: Build.Int }, createdAt: defaultContext.env.length }]);
		expect(Array.from(guards(first.context), g => g.formula)).toEqual([guard, applied]);
	});

	it("returns a false VC for incompatible literal types without inferring a precondition", () => {
		const { answer, constraints } = VerificationServiceV2().subtype(NF.Constructors.Atom("Num"), NF.Constructors.Atom("String"), defaultContext, Metas.empty);
		expect(answer).toEqual(Build.false_());
		expect(constraints).toEqual([]);
	});

	it("resolves the literal argument of withConfig and keeps the independent state obligation", () => {
		const { constraints } = verify("withConfig");
		const calls = constraints.filter(c => isMatching(Horn.Positive, c.goal));
		expect(calls).toHaveLength(2);
		const [state, key] = calls;
		assert(isMatching(Horn.Assumed, state.goal) && isMatching(Horn.Assumed, key.goal));
		const [hole] = key.goal.args;
		expect(state.goal.args[0].arg.sort).toEqual(Build.uninterpreted("State"));
		expect(state.goal.args[0].kappa).not.toBe(hole.kappa);
		expect(simplify(state)).toEqual({ guards: [], goal: state.goal });
		expect(Array.from(guards(key.context), g => g.formula)).toEqual([DSL.eq(hole.arg, Build.str("config"))]);
		expect(simplify(key)).toEqual({
			guards: [],
			goal: DSL.eq(Build.hole(hole.kappa, Build.str("config")), Build.bool(true)),
		});
	});

	it.each([
		["relay", "unknown", "valid"],
		["localRelay", "unknown", "valid"],
		["declared", "invalid", "invalid"],
		["withConfig", "unknown", "unknown"],
	] as const)("checks %s with its scoped assignment", (name, before, after) => {
		const { answer, constraints } = verify(name);
		const assignment = solve(constraints);
		expect(Validity.check(answer.vc).tag).toBe(before);
		expect(Validity.check(answer.vc, assignment).tag).toBe(after);
		if (after !== "valid") {
			expect(assignment.size).toBe(0);
			return;
		}
		assert(answer.vc.tag === "Forall");
		const [state] = answer.vc.binders;
		const inferred = [...assignment.values()];
		const psi = inferred.find(p => p.param.name === state.name);
		expect(psi).toMatchObject({
			param: state,
			body: {
				tag: "Atom",
				op: "=",
				args: [
					{
						tag: "App",
						head: { tag: "Const", name: "$live" },
						args: [
							Build.var_(state.name, state.sort),
							Build.const_("String", Build.uninterpreted("Type")),
							Build.const_("Num", Build.uninterpreted("Type")),
							{ tag: "Const", name: "Fetch" },
						],
					},
					Build.bool(true),
				],
			},
		});
		expect(inferred.find(p => p.param.sort.tag === "String")?.body).toEqual(Build.true_());
		expect(assignment.size).toBe(2);
	});
});

function verify(name: string) {
	const declaration = elaborateModule(source).declarations.find(d => d.name === name);
	assert(declaration?.elaborated, declaration?.error);
	const { tm, ty, ctx, registry } = declaration.elaborated;
	const { answer, constraints } = VerificationServiceV2().letdec(name, tm, ty, ctx, registry);
	assert(!Eff.failed(answer));
	return { answer, constraints };
}
