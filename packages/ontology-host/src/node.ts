import { Buffer } from "node:buffer";
import { BackendError } from "@party-stack/ontology-backend";
import { Effect, Redacted } from "effect";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
/** Only for trusted, bundled ESM. Runs in the current Node process with all of
 * its privileges. Do not supply this loader for untrusted or remote authors. */
export const loadTrustedJavaScript: NonNullable<FunctionResolvers["loadJavaScript"]> = ({ source }) =>
    Effect.tryPromise({
        try: async () => {
            const url = "data:text/javascript;base64," + Buffer.from(source, "utf8").toString("base64");
            return (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
        },
        catch: (cause) =>
            new BackendError({
                operation: "deploy",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "The JavaScript artifact could not be loaded.",
                cause: Redacted.make(cause),
            }),
    });
