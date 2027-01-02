import {
    deliveryFields,
    moduleOutput,
    schema as s,
    type ModuleProvider,
    type ObjectOf,
} from "@party-stack/ontology-spec";

export const properties = { ...deliveryFields, step: s.integer(), steps: s.integer() };
export const contract = {
    id: "party-stack.workflow",
    user: s.string(),
};
/** Clients only need the run summary, independently of the interpreter,
 * its deployment, and the versions of stored continuations. */
export const workflowOntology = s.ontology({
    ...contract,
    objectTypes: { WorkflowRun: s.objectType({ primaryKey: "id", properties }) },
});
export type WorkflowRun = ObjectOf<typeof workflowOntology.Type, "WorkflowRun">;
/** A normal provider for composition. Only run summaries are in this
 * contract. The host checks the installed projection for the current user. */
export const workflowActivity = <const P extends ModuleProvider>(application: P) =>
    moduleOutput(application, workflowOntology);
