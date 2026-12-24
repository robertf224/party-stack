import { ActionLogicStep } from "./ir/generated/builders.js";
import { exprIr, projectRecord, type Operand, type Ref } from "./query/typed.js";
import type { ObjectSchema } from "./author.js";

export { createOntology } from "./query/typed.js";

declare const target: unique symbol;
/** A parameter identifying an object. Its primary key is the only serialized value. */
export interface ObjectParameter<D extends ObjectSchema> {
    readonly [target]: D;
}
type Input<D extends ObjectSchema> = Ref<unknown> & ObjectParameter<D>;
type Optional<D extends ObjectSchema> = {
    [K in keyof D["fields"]]: D["fields"][K] extends { optional: true } ? K : never;
}[keyof D["fields"]];
type Values<D extends ObjectSchema> = {
    [K in keyof D["fields"]]: Operand<D["fields"][K]["Type"], "row">;
};
type Create<D extends ObjectSchema> = Omit<Values<D>, Optional<D>> & Partial<Pick<Values<D>, Optional<D>>>;
type Update<D extends ObjectSchema> = Partial<Omit<Values<D>, D["options"]["primaryKey"]>>;

function reference(input: Input<ObjectSchema>) {
    const object = input[exprIr];
    if (object.kind !== "inputReference") throw new TypeError("Expected an object parameter");
    return object.value;
}

function assignments(fields: Record<string, unknown>) {
    return projectRecord([], () => fields).value.fields.map(({ name, value }) => ({
        property: [name],
        value,
    }));
}

export function createFor<B extends Record<string, ObjectSchema>>() {
    return <N extends keyof B & string>(objectType: N, values: Create<B[NoInfer<N>]>) =>
        ActionLogicStep.createObject({ objectType, values: assignments(values) });
}
export function updateObject<D extends ObjectSchema>(input: Input<D>, changes: Update<NoInfer<D>>) {
    return ActionLogicStep.updateObject({ object: reference(input), values: assignments(changes) });
}
export function deleteObject<D extends ObjectSchema>(input: Input<D>) {
    return ActionLogicStep.deleteObject({ object: reference(input) });
}
