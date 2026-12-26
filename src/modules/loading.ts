import * as EB from "@yap/elaboration";
import * as Src from "@yap/src/index";

import * as V2 from "@yap/elaboration/shared/monad.v2";

import * as Sub from "@yap/elaboration/unification/substitution";

import * as Eff from "@yap/utils/effects";
import * as M from "@yap/elaboration/shared/effects";
import * as Metas from "@yap/elaboration/shared/metas";

import { Either } from "fp-ts/lib/Either";
import * as R from "fp-ts/lib/Record";
import * as E from "fp-ts/lib/Either";

import fs from "fs";
import { resolve } from "path";
import Nearley from "nearley";
import Grammar from "@yap/src/grammar";
import * as A from "fp-ts/lib/Array";

import * as P from "@yap/elaboration/shared/provenance";

type LoadOpts = { outDir: string; baseUrl: string };
const LoadDefaults: LoadOpts = { outDir: "./bin/", baseUrl: "./yap/" };
import { defaultContext } from "@yap/shared/lib/constants";

type ModuleName = string;
export const globalModules: Record<ModuleName, Interface> = {};

export type Declaration = { binders: EB.NF.Telescope; source: "ffi" };

export type Interface = {
	imports: Record<string, Separated>;
	exports: string[];

	foreign: [string, Either<V2.Err, EB.AST>][];
	letdecs: [string, Either<V2.Err, EB.AST>][];
	errors: V2.Err[];
	declarations: Record<string, Declaration>;
	zonker: Sub.Subst;
};

type Separated = [Array<[string, V2.Err]>, Array<[string, EB.AST]>];

export const mkInterface = (moduleName: ModuleName, visited: string[] = [], opts: LoadOpts = LoadDefaults): Interface => {
	if (globalModules[moduleName]) {
		return globalModules[moduleName];
	}

	if (visited.includes(moduleName)) {
		throw new Error("Circular dependency detected: " + visited.join(" -> ") + " -> " + moduleName);
	}

	const str = fs.readFileSync(resolve(process.cwd(), opts.baseUrl, moduleName), { encoding: "utf-8" });
	const parser = new Nearley.Parser(Nearley.Grammar.fromCompiled(Grammar));

	const data = parser.feed(str);
	if (data.results.length !== 1) {
		throw new Error("Failed to parse module: " + moduleName + ". Too many parse results: " + data.results.length);
	}
	const mod: Src.Module = data.results[0];

	const files = mod.imports.map(stmt => {
		const iface = mkInterface(stmt.filepath, [moduleName, ...visited], opts);
		const { left, right } = A.separate<[string, V2.Err], [string, EB.AST]>(
			resolveImports(stmt, iface).map(([name, entry]) =>
				E.Bifunctor.bimap(
					entry,
					error => [name, error],
					ast => [name, ast],
				),
			),
		);
		const foreigns = new Set(right.flatMap(([, [term]]) => (term.type === "Var" && term.variable.type === "Foreign" ? [term.variable.name] : [])));
		const declarations = Object.entries(iface.declarations).filter(([name]) => foreigns.has(name));
		return { name: stmt.filepath.replace(".yap", ""), imports: [left, right] satisfies Separated, declarations };
	});
	const imports = Object.fromEntries(files.map(file => [file.name, file.imports]));
	const declarations = Object.fromEntries(files.flatMap(file => file.declarations));
	const local = EB.Mod.elaborate(mod, {
		...defaultContext,
		imports: { ...defaultContext.imports, ...R.fromEntries(files.flatMap(file => file.imports[1])) },
		ffi: { ...defaultContext.ffi, ...declarations },
	});
	const iface: Interface = { ...local, imports, declarations: { ...declarations, ...local.declarations } };
	iface.errors.forEach(err => {
		V2.display(err);
		console.error(Eff.run(() => P.display(err.provenance || [], { cap: 100 }), [M.reader.handlers(err.ctx), Metas.registry.handlers({})])[0]);
	});

	iface.letdecs.forEach(([name, result]) => {
		if (E.isLeft(result)) {
			console.warn(`Error in module ${moduleName} for let ${name}:`);
			V2.display(result.left);
			console.error(Eff.run(() => P.display(result.left.provenance || [], { cap: 100 }), [M.reader.handlers(result.left.ctx), Metas.registry.handlers({})])[0]);
		}
	});

	globalModules[moduleName] = iface;
	return iface;
};

const resolveImports = (stmt: Src.Import, imported: Interface): [string, Either<EB.V2.Err, EB.AST>][] => {
	const defs = imported.letdecs.concat(imported.foreign);

	const publicVars = defs.filter(([id]) => imported.exports.includes(id));
	if (stmt.type === "*") {
		return publicVars.filter(([id]) => !stmt.hiding.includes(id));
	}

	if (stmt.type === "explicit") {
		return publicVars.filter(([id]) => stmt.names.includes(id));
	}

	if (stmt.type === "qualified") {
		return publicVars.filter(([id]) => !stmt.hiding.includes(id)).map(([id, ast]) => [`$${stmt.as}_${id}`, ast]);
	}

	return publicVars;
};
