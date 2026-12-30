/** Host lifecycle. User-defined subscriptions are installed by writing a
 * subscription property through an ordinary authorized action. */
export { manageSubscriptions, takeLocalSubscription } from "./stored.js";
export { preparePrograms, hasPrograms } from "./programs.js";
