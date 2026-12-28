/** Host lifecycle. User-defined subscriptions are installed by writing a
 * subscription property through an ordinary authorized action. */
export { activitySurface as workflowActivity } from "./workflowModule.js";
export { manageSubscriptions } from "./stored.js";
export { hasWorkflowActions, preparePrograms } from "./programs.js";
export type { WorkflowRunner, HostedWorkflows } from "./workflows.js";
