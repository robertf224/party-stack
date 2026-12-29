/** These operations only write owner state. Any remote logout happens after
 * a successful commit. All other providers run without a storage transaction. */
export const atomicActions = new Set([
    "forgetConnection",
    "disconnectConnection",
    "forgetApiKey",
    "disconnectApiKey",
    "forgetExternalSession",
    "disconnectExternalSession",
    "expireCredentials",
]);
