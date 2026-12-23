import { match } from "ts-pattern";
import * as NF from "../index";

import * as Lit from "@yap/shared/literals";
import * as Icit from "@yap/shared/implicitness";
import * as Q from "@yap/shared/modalities/multiplicity";
import * as PP from "@yap/shared/pretty";
import * as R from "@yap/shared/rows";

import * as Eff from "@yap/utils/effects";

import * as EB from "@yap/elaboration";
import { options } from "@yap/shared/config/options";
import * as M from "@yap/elaboration/shared/effects";
import * as Metas from "@yap/elaboration/shared/metas";
import { bound, Display, type Opts, rowDocs } from "@yap/elaboration/pretty/pretty";

const identityRow = { term: (d: PP.Doc) => d, var: (v: PP.Doc) => v };

export const doc = function* (value: NF.Value, opts: Opts = { deBruijn: false }): Display<PP.Doc> {
	const go = (v: NF.Value) => doc(v, opts);
	const face = (v: NF.Value): NF.Value =>
		match(v)
			.with(NF.Patterns.Glued, ({ folded, unfolded }) => face(opts.unfold === "definitions" ? unfolded : folded))
			.otherwise(() => v);

	return yield* match(value)
		.with(NF.Patterns.Glued, function* (glued) {
			return yield* go(face(glued));
		})
		.with({ type: "Lit" }, function* ({ value: lit }) {
			return Lit.display(lit);
		})
		.with({ type: "Var" }, function* ({ variable }) {
			return yield* match(variable)
				.with({ type: "Bound" }, function* ({ lvl }) {
					const { env } = yield* M.reader.ask();
					const idx = env.length - 1 - lvl;
					const name = env[idx]?.name.variable ?? `L${lvl}`;
					return name + (opts.deBruijn ? `#L${lvl}` : "");
				})
				.with({ type: "Free" }, function* ({ name }) {
					return name;
				})
				.with({ type: "Label" }, function* ({ name }) {
					return `:${name}`;
				})
				.with({ type: "Foreign" }, function* ({ name }) {
					return `FFI.${name}`;
				})
				.with({ type: "DepLabel" }, function* ({ name, lvl }) {
					return `&${name}` + (opts.deBruijn ? `#L${lvl}` : "");
				})
				.with({ type: "NuLabel" }, function* ({ name, lvl }) {
					return `$${name}` + (opts.deBruijn ? `#L${lvl}` : "");
				})
				.with({ type: "Meta" }, function* ({ val }) {
					const entry = (yield* Metas.registry.get())[val];
					if (entry?.solution) {
						return yield* go(entry.solution);
					}
					if (opts.annotated && options.verbose && entry) {
						return ["(?", `${val}`, " :: ", yield* go(entry.annotation), ")"] satisfies PP.Doc;
					}
					return `?${val}`;
				})
				.exhaustive();
		})
		.with({ type: "Neutral" }, function* ({ value: v }) {
			return yield* go(v);
		})
		.with({ type: "Bubble" }, function* ({ meta, identity, payload }) {
			return ["bubble#", `${meta}`, " (suspend @", yield* go(identity), " ", yield* go(payload), ")"] satisfies PP.Doc;
		})
		.with(NF.Patterns.Reset, function* ({ value, handling }) {
			return ["reset @", yield* go(handling.identity), " ", yield* go(handling.handler), " in ", yield* go(value)] satisfies PP.Doc;
		})
		.with(NF.Patterns.Proj, function* ({ base, label }) {
			return [yield* go(base), ".", label] satisfies PP.Doc;
		})
		.with(NF.Patterns.Match, function* ({ scrutinee }) {
			return ["match ", yield* go(scrutinee), " …"] satisfies PP.Doc;
		})
		.with(NF.Patterns.Inj, function* ({ base, label, injected }) {
			return ["inj ", label, " ", yield* go(injected), " into ", yield* go(base)] satisfies PP.Doc;
		})
		.with({ type: "Abs", binder: { type: "Mu" } }, function* ({ binder }) {
			return binder.source;
		})
		.with({ type: "Abs" }, function* ({ binder, closure }) {
			const b: PP.Doc = yield* match(binder)
				.with({ type: "Lambda" }, function* ({ variable, annotation }) {
					return ["λ(", variable, ": ", yield* go(annotation), ")"] satisfies PP.Doc;
				})
				.with({ type: "Psi" }, function* ({ variable, requirement }) {
					return requirement ? ["ψ", variable, " [| ", yield* go(requirement), " |]"] : ["ψ", variable];
				})
				.with({ type: "Phi" }, function* ({ variable, annotation }) {
					return ["ϕ(", variable, ": ", yield* go(annotation), ")"] satisfies PP.Doc;
				})
				.with({ type: "Pi" }, function* ({ variable, annotation }) {
					return ["Π(", variable, ": ", yield* go(annotation), ")"] satisfies PP.Doc;
				})
				.with({ type: "Mu" }, function* ({ variable, annotation }) {
					return ["μ(", variable, ": ", yield* go(annotation), ")"] satisfies PP.Doc;
				})
				.with({ type: "Sigma" }, { type: "SigmaV2" }, function* ({ variable, annotation }) {
					return ["Σ(", variable, ": ", yield* go(annotation), ")"] satisfies PP.Doc;
				})
				.with({ type: "Nu" }, function* ({ mode, scoped }) {
					return ["ν", mode, " ", yield* M.reader.local(_ => closure.ctx, EB.Display.doc(EB.Constructors.Row(scoped), opts))] satisfies PP.Doc;
				})
				.exhaustive();

			const arrow = match(binder)
				.with({ type: "Sigma" }, { type: "SigmaV2" }, { type: "Nu" }, { type: "Psi" }, { type: "Phi" }, () => ".")
				.with({ icit: "Implicit" }, () => "=>")
				.otherwise(() => "->");

			/* Sigma and Nu add no env entry, so their bodies display under the stored env alone. */
			const scope = binder.type === "Sigma" || binder.type === "Nu" ? closure.ctx : bound(binder.variable)(closure.ctx);
			const body = yield* M.reader.local(_ => scope, EB.Display.doc(closure.term, opts));

			return PP.group([b, " ", arrow, PP.nest(2, [PP.line, PP.closure(body, EB.Display.Env(scope.env))])]);
		})
		.with({ type: "App" }, function* ({ func, arg, icit }) {
			const [fn, operand] = [face(func), face(arg)];
			const needsFnParens = fn.type !== "Var" && fn.type !== "Lit" && fn.type !== "App";
			const needsArgParens = operand.type === "Abs" || operand.type === "App";
			return PP.app(PP.parensIf(needsFnParens, yield* go(func)), Icit.display(icit), PP.parensIf(needsArgParens, yield* go(arg)));
		})
		.with({ type: "Row" }, function* ({ row }) {
			return R.displayDoc(identityRow)(yield* rowDocs(row, go, (v: NF.Variable) => go(NF.mk({ type: "Var", variable: v }))));
		})
		.with({ type: "Modal" }, function* ({ modalities, value: v }) {
			return ["<", Q.display(modalities.quantity), "> ", yield* go(v), " [| ", yield* go(modalities.liquid), " |]"] satisfies PP.Doc;
		})
		.with({ type: "External" }, function* (external) {
			const args = yield* Eff.traverse(external.args, function* (value, i): Display<PP.Doc> {
				return [Icit.display(NF.elimination(external.binders[i])), "(", yield* go(value), ")"] satisfies PP.Doc;
			});
			return PP.group(["(", external.name, ":", PP.nest(2, [PP.line, ...PP.intersperse(" ", args)]), ")"]);
		})
		.with({ type: "Existential" }, function* (existential) {
			const ctx = yield* M.reader.ask();
			const xtended = bound(existential.variable)(ctx);
			const packed = yield* M.reader.local(_ => xtended, go(existential.body.value));
			return PP.group([
				"∃(",
				existential.variable,
				": ",
				yield* go(existential.annotation),
				").",
				PP.nest(2, [PP.line, "<packed: ", packed, " -| ", EB.Display.Env(xtended.env), ">"]),
			]);
		})
		.exhaustive();
};

export const display = function* (value: NF.Value, opts: Opts = { deBruijn: false }): Display<string> {
	return PP.render(yield* doc(value, opts));
};
