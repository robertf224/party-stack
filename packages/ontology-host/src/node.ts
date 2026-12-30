import { Buffer } from "node:buffer";
import { BackendError } from "@party-stack/ontology-backend";
import { guestAction } from "@party-stack/ontology-storage/module";
import { Effect, Redacted } from "effect";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
/** Only for trusted, bundled ESM. Runs in the current Node process with all of
 * its privileges. Do not supply this loader for untrusted or remote authors. */
export const loadTrustedJavaScript: NonNullable<FunctionResolvers["loadJavaScript"]> = ({
    source,
    kind,
    mode,
}) =>
    Effect.tryPromise({
        try: async () => {
            const url = "data:text/javascript;base64," + Buffer.from(source, "utf8").toString("base64");
            const exports = (await import(/* @vite-ignore */ url)) as Record<string, unknown>;
            if (kind !== "actionType" || mode === "edits") return exports;
            return Object.fromEntries(
                Object.entries(exports).map(([name, value]) => [
                    name,
                    typeof value === "function"
                        ? guestAction(value as Parameters<typeof guestAction>[0])
                        : value,
                ])
            );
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
