import type { TypeDef } from "../ir/generated/types.js";
import type { ValidationIssue } from "../utils/validation.js";
import type { attachment } from "../utils/values.js";

/** Part of a message: text, or an attachment handle (an image the model takes as input). */
export type GeneratePart =
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "attachment"; readonly attachment: attachment };

export interface GenerateMessage {
    readonly role: "user" | "assistant";
    readonly content: readonly GeneratePart[];
}

/** One generation request: one response, no streaming. */
export interface GenerateRequest {
    /** A model in the ontology's `models`. */
    readonly model: string;
    /** System instructions, kept apart from messages because providers place them differently. */
    readonly instructions?: string;
    /** At least one. The first is the user's. */
    readonly messages: readonly GenerateMessage[];
    /** The output's type. Omitted: the result is the completion text. */
    readonly output?: TypeDef;
    readonly maxOutputTokens?: number;
}

export interface GenerateUsage {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
}

/** What a provider or model handler returns, before the output is decoded. */
export interface GenerateOutput {
    /** The completion text, or JSON the provider already parsed. */
    readonly output: unknown;
    readonly usage?: GenerateUsage;
}

export interface GenerateResult<T = unknown> {
    /** The decoded output, or the completion text. */
    readonly value: T;
    /** Output dropped while decoding, by path. Empty for text. */
    readonly issues: readonly ValidationIssue[];
    readonly usage?: GenerateUsage;
}
