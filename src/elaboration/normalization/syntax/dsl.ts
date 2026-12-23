import * as NF from "@yap/elaboration/normalization";
import { Implicitness } from "@yap/shared/implicitness";
import { OP_ADD, OP_AND, OP_DIV, OP_EQ, OP_GT, OP_GTE, OP_LT, OP_LTE, OP_MUL, OP_NEQ, OP_NOT, OP_OR, OP_SUB, PrimOps } from "@yap/shared/lib/primitives";
import { NonEmptyArray } from "fp-ts/NonEmptyArray";

const operator = (name: string, ...args: NF.Value[]) =>
	NF.Constructors.External(
		name,
		PrimOps[name],
		args.map(value => ({ icit: "Explicit", value })),
	);

const binary = (name: string) => (x: NF.Value, y: NF.Value) => operator(name, x, y);

export const Unop = { not: (x: NF.Value) => operator(OP_NOT, x) };
export const Binop = {
	and: binary(OP_AND),
	or: binary(OP_OR),
	lt: binary(OP_LT),
	gt: binary(OP_GT),
	lte: binary(OP_LTE),
	gte: binary(OP_GTE),
	eq: binary(OP_EQ),
	neq: binary(OP_NEQ),
	add: binary(OP_ADD),
	sub: binary(OP_SUB),
	mul: binary(OP_MUL),
	div: binary(OP_DIV),
};

export const Apply = (icit: Implicitness, func: NF.Value, ...args: NonEmptyArray<NF.Value>): NF.Value => {
	return args.reduce((f, a) => NF.Constructors.App(f, a, icit), func);
};
