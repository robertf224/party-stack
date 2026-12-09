import type { TypeDef } from "../ir/generated/types.js";
import type { ValidationIssue } from "../utils/validation.js";
import type { attachment } from "../utils/values.js";

/** What a function that takes its return type from a parameter (`returnTypeArgument`) returns: the
 * value, decoded against that type keeping what it can, and what decoding dropped. */
export interface FunctionResult<T = unknown> {
    readonly value: T;
    /** Output dropped while decoding, by path. */
    readonly issues: readonly ValidationIssue[];
}

/** Part of a model message, as a union value: text, or an image attachment handle. */
export type ModelPart =
    | { readonly kind: "text"; readonly value: string }
    | { readonly kind: "attachment"; readonly value: attachment };

export interface ModelMessage {
    readonly role: "user" | "assistant";
    readonly content: readonly ModelPart[];
}

/** The parameters of a function with the `model` contract. */
export interface ModelParameters {
    /** System instructions, kept apart from messages because providers place them differently. */
    readonly instructions?: string;
    /** At least one. The first is the user's. */
    readonly messages: readonly ModelMessage[];
    /** The result's type, as a type argument. Omitted: the result is the completion text. */
    readonly output?: TypeDef;
    readonly maxOutputTokens?: number;
}
