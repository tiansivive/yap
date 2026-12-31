import assert from "node:assert";
import { describe, expect, it } from "vitest";
import * as EB from "@yap/elaboration";
import * as NF from "@yap/elaboration/normalization";
import * as Metas from "@yap/elaboration/shared/metas";
import { defaultContext } from "@yap/shared/lib/constants";
import * as Eff from "@yap/utils/effects";
import { elaborateModule } from "../../elaboration/__tests__/module";
import { run, VC } from "../V2/effects";
import { infer } from "../V2/infer";
import { VerificationServiceV2 } from "../V2/service";
import { Build, DSL, Print } from "../solver/ivl";
import { Validity } from "../validity";
import { hole, witness } from "./constraints";

const source = String.raw`
foreign Fetch: Effect String Num;
let fetch: (st |- key: String [| \v -> live st Fetch |]) -> Num = \key -> suspend @Fetch key;
let relay = \key -> fetch key;
let localRelay = \key -> { let unused: Num = unused; return fetch key; };
let declared: String -> Num = \key -> fetch key;
let withConfig: (get: String -> Num) -> Num = \get -> get "config";
let weaken:
    (f: (x: Num [| \z -> z < 8 |]) -> Num [| \r -> x == 5 |]) ->
        (x: Num [| \z -> z < 8 |]) -> Num [| \r -> x > 0 |] = \f -> f;
`;

describe("Verification requirements", () => {
	it("retains each conjunct's diagnostic origin under the same guard", () => {
		const lower = DSL.gt(DSL.x, DSL.int(0));
		const upper = DSL.lt(DSL.x, DSL.int(10), "upper bound");
		const goal = Build.andWithOrigin([lower, upper], "range");
		const guard = DSL.gt(DSL.x, DSL.int(-1));
		const { answer } = run(defaultContext, Metas.empty, function* () {
			const kappa = yield* EB.Liquid.hole(NF.Constructors.Atom("Num"));
			const premise = Build.and(hole(kappa.val, DSL.x), guard);
			return yield* infer(VC.bind([witness("x", premise)], VC.require(goal)));
		});
		assert(!Eff.failed(answer));
		const [input] = answer.assignment.values();
		expect(input.body).toEqual(DSL.and(DSL.implies(guard, { ...lower, origin: "range" }, "range"), DSL.implies(guard, upper, "upper bound")));
		expect(answer.validity.tag).toBe("valid");
	});

	it("keeps a predicate applied to a literal in the premise of the original VC", () => {
		const premise = hole(2, DSL.int(1));
		const entry = witness("x", premise);
		const goal = DSL.gt(DSL.x, DSL.int(0));
		const { answer } = run(defaultContext, Metas.empty, () => infer(VC.bind([entry], VC.require(goal))));
		assert(!Eff.failed(answer));
		expect(answer.vc).toEqual(DSL.forall([entry.binding.binder], DSL.implies(premise, goal)));
		expect(answer.assignment.size).toBe(0);
		expect(answer.validity.tag).toBe("unknown");
	});

	it("returns a false VC for incompatible literal types without inferring a precondition", () => {
		const { answer } = VerificationServiceV2().subtype(NF.Constructors.Atom("Num"), NF.Constructors.Atom("String"), defaultContext, Metas.empty);
		expect(answer).toEqual({ vc: Build.false_(), requirements: [] });
	});

	it("uses the argument equality from the result refinement of weaken", () => {
		const { vc, requirements } = verify("weaken");
		expect(Print.formula(vc)).toMatch(/\(= (\S+) 5\)\s+\(> \1 0\)/);
		expect(requirements).toMatchObject([{ tag: "Call", hole: { arg: { sort: Build.uninterpreted("State") } } }]);
	});

	it("checks a nested binding under the outer guard while its predicate remains open", () => {
		const { answer } = run(defaultContext, Metas.empty, function* () {
			const kappa = yield* EB.Liquid.hole(NF.Constructors.Atom("Num"));
			const premise = DSL.and(hole(kappa.val, DSL.x), DSL.eq(DSL.x, DSL.int(5)));
			const body = infer(VC.require(DSL.gt(DSL.x, DSL.int(0))));
			return yield* VC.bind([witness("x", premise)], body);
		});
		assert(!Eff.failed(answer));
		expect(answer.validity.tag).toBe("valid");
		expect(answer.assignment.size).toBe(0);
	});

	it("restores the parent context after a result refinement uses its argument as a parameter", () => {
		const { x, y, int, gt, eq, add } = DSL;
		const argument = witness("x", eq(x, int(5)));
		const dependent = witness("y", eq(y, add(x, int(1))));
		const goal = gt(y, int(3));
		const { answer } = run(defaultContext, Metas.empty, function* () {
			const kappa = yield* EB.Liquid.hole(NF.Constructors.Atom("Num"));
			const result = witness("r", hole(kappa.val, x));
			function* body() {
				const before = yield* VC.require(goal);
				const child = yield* infer(VC.bind([result], VC.require(goal)));
				const after = yield* VC.require(goal);
				return { ...VC.and(before, child, after), before, child, after };
			}
			return yield* VC.bind([argument, dependent], body());
		});
		assert(!Eff.failed(answer));
		expect(answer.before.requirements).toEqual([]);
		const [input] = answer.child.assignment.values();
		expect(input.body).toEqual(DSL.implies(eq(x, int(5)), gt(add(x, int(1)), int(3))));
		expect(answer.after.requirements).toEqual([]);
	});

	it("resolves the literal argument of withConfig and keeps the independent state obligation", () => {
		const { vc, requirements } = verify("withConfig");
		const [state, key] = requirements;
		assert(state.tag === "Call" && key.tag === "Call");
		expect(state.hole.kappa).not.toBe(key.hole.kappa);
		expect(requirements).toMatchObject([
			{ hole: { arg: { tag: "Var", sort: Build.uninterpreted("State") } }, guards: [] },
			{ hole: { arg: Build.str("config") }, guards: [] },
		]);
		expect(Print.formula(vc)).toMatch(/\(= \S+ "config"\)/);
	});

	it.each([
		["relay", "unknown", "valid"],
		["localRelay", "unknown", "valid"],
		["declared", "invalid", "invalid"],
		["withConfig", "unknown", "unknown"],
	] as const)("checks %s with its scoped assignment", (name, before, after) => {
		const { vc, assignment } = verify(name);
		expect(Validity.check(vc).tag).toBe(before);
		expect(Validity.check(vc, assignment).tag).toBe(after);
		if (after !== "valid") {
			expect(assignment.size).toBe(0);
			return;
		}
		assert(vc.tag === "Forall");
		const [state] = vc.binders;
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
	const { answer } = VerificationServiceV2().letdec(name, tm, ty, ctx, registry);
	assert(!Eff.failed(answer));
	return answer;
}
