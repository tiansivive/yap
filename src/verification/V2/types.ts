import type * as Horn from "../horn";
import type * as NF from "@yap/elaboration/normalization";
import type { IVL } from "../solver/ivl/types";
import type { Verification } from "./effects";

export type VerificationArtefacts = {
	vc: IVL.Formula;
	requirements: Horn.Requirements;
	nf?: NF.Value;
};

export type SynthResult = VerificationArtefacts & { ty: NF.Value };

export type VerificationResult<T = VerificationArtefacts> = Verification<T>;

export type Obligation = {
	label: string;
	expr: IVL.Formula;
	context?: {
		term?: string;
		type?: string;
		description?: string | string[];
	};
};
