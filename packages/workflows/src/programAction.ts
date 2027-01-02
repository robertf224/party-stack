import {
    Type,
    privateAction,
    type OntologyDefinition,
    type PrivateImplementation,
    type PrivateModule,
} from "@party-stack/ontology-spec";
import { compileWorkflow } from "./compiler.js";
import { buildProgram, type ProgramScope } from "./deliveryProgram.js";

export type ActionBody<O extends OntologyDefinition, P, Targets = {}> = (
    scope: ProgramScope<O, P, Targets>
) => Record<string, unknown> | void;

/** A module can define its own private state and receipt actions. The
 * workflow builder only runs while assembling the implementation. */
export function programAction<const K extends string = never>(
    activity: PrivateModule,
    options?: { readonly receipt?: K }
) {
    const metadata = [...(activity.metadata ?? [])];
    for (const name of ["step", "steps"]) {
        if (!metadata.some((field) => field.name === name))
            metadata.push({ name, displayName: name, type: Type.integer({}) });
    }
    return <O extends OntologyDefinition, P, Targets = {}>(
        body: ActionBody<NoInfer<O>, NoInfer<P>, NoInfer<Targets>>
    ): PrivateImplementation<O, P, [K] extends [never] ? void : Record<K, string>, Targets> =>
        privateAction(
            { ...activity, metadata },
            (ir, fields) => compileWorkflow(ir, buildProgram(ir, fields, body)),
            options
        );
}
