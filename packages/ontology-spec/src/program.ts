import { ObjectEdit } from "./ir/generated/builders.js";
import { lookup as readReference } from "./query/ir.js";
import {
    caseWhen,
    eq,
    refOf,
    exprIr,
    lower,
    projectRecord,
    subscribe,
    type Expr,
    type Operand,
    type Ref,
} from "./query/typed.js";
import type { ObjectSchema, Shape } from "./author.js";
import type { AtomicProgram } from "./ir/generated/types.js";

export { createOntology, subscribe, user } from "./query/typed.js";

/** Compile one shared instruction. Atomic edits never initiate external I/O. */
export function atomicProgram(edits: readonly ObjectEdit[]): AtomicProgram {
    return { kind: "atomic", edits: [...edits] };
}

/** Build both branches once. At execution the same boolean expression as
 * CASE chooses one group of edits, evaluated in the enclosing transaction. */
export function when(
    condition: Operand<boolean, "row">,
    yes: () => readonly ObjectEdit[],
    no?: () => readonly ObjectEdit[]
) {
    return ObjectEdit.if({ condition: lower(condition), then: [...yes()], else: no ? [...no()] : [] });
}

/** A receiving action exchanges its one-use token for the next
 * subscription. The final event clears the optional owner property. */
export const continueDelivery = (token: Expr<string | undefined, "row">) =>
    caseWhen({ when: eq(token, null), then: null }, { else: subscribe(token) });

declare const target: unique symbol;
/** A parameter identifying an object. Its primary key is the only serialized value. */
export interface ObjectParameter<D extends ObjectSchema> {
    readonly [target]: D;
}
declare const account: unique symbol;
/** Reading an account through user() does not make it a mutable action parameter. */
export interface UserReference<D extends ObjectSchema> {
    readonly [account]: D;
}
type Input<D extends ObjectSchema> = Ref<unknown> & ObjectParameter<D>;
type Optional<D extends ObjectSchema> = {
    [K in keyof D["fields"]]: D["fields"][K] extends { optional: true } ? K : never;
}[keyof D["fields"]];
type Values<D extends ObjectSchema> = {
    // Omission leaves a field untouched. Explicit null clears an optional field.
    [K in keyof D["fields"]]: Operand<D["fields"][K]["Type"] | (K extends Optional<D> ? null : never), "row">;
};
type Create<D extends ObjectSchema> = Omit<Values<D>, Optional<D>> & Partial<Pick<Values<D>, Optional<D>>>;
type Update<D extends ObjectSchema> = Partial<Omit<Values<D>, D["options"]["primaryKey"]>>;

function reference(input: Input<ObjectSchema>) {
    const object = input[exprIr];
    if (object.kind !== "inputReference") throw new TypeError("Expected an object parameter");
    return object.value;
}

/** Read a parameter through the same authorized snapshot as its action. */
export function lookup<D extends ObjectSchema>(
    input: Input<D> | (Ref<unknown> & UserReference<D>)
): Ref<Shape<D["fields"]>> {
    return refOf(readReference(input[exprIr]));
}
function assignments(fields: Record<string, unknown>) {
    return projectRecord([], () => fields).value.fields.map(({ name, value }) => ({
        property: [name],
        value,
    }));
}

export function createFor<B extends Record<string, ObjectSchema>>() {
    return <N extends keyof B & string>(objectType: N, values: Create<B[NoInfer<N>]>) =>
        ObjectEdit.createObject({ objectType, values: assignments(values) });
}
export function updateObject<D extends ObjectSchema>(input: Input<D>, changes: Update<NoInfer<D>>) {
    return ObjectEdit.updateObject({ object: reference(input), values: assignments(changes) });
}
export function deleteObject<D extends ObjectSchema>(input: Input<D>) {
    return ObjectEdit.deleteObject({ object: reference(input) });
}
