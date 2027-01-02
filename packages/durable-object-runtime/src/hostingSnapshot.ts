import { BackendError } from "@party-stack/ontology-backend";
import { policyView } from "@party-stack/ontology-backend/policy";
import { bindingReader } from "@party-stack/ontology-host";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import type { OntologyView } from "@party-stack/ontology-host";
import type { ReferenceSnapshot } from "@party-stack/ontology-host/projection";
import type { OntologyReference } from "@party-stack/ontology-spec";

export type Read = (encoded: string) => Promise<string>;
const requestCodec = Table.make<Parameters<ReferenceSnapshot>[0]>({ name: "object-snapshot-request" });
const resultCodec = Table.make<Effect.Success<ReturnType<ReferenceSnapshot>>>({
    name: "object-snapshot-result",
});

const missing = () =>
    new BackendError({
        operation: "object.snapshot",
        kind: "NotFound",
        message: "Source unavailable.",
        retryable: false,
    });

// RPC disposes argument stubs when the method returns. The response can
// still be streaming then, so retain the copies in the request scope.
export const retain = <A extends Disposable>(stub: { dup(): A }) =>
    Effect.acquireRelease(
        Effect.sync(() => stub.dup()),
        (copy) => Effect.sync(() => copy[Symbol.dispose]())
    );

/** A callback to the caller's existing local transaction. An ordinary RPC
 * back to this object could wait on the very transaction using the handle. */
export const snapshotReader = Effect.fnUntraced(function* (
    view: () => OntologyView,
    source: OntologyReference["source"],
    borrowed?: ReferenceSnapshot
) {
    if (!source) return yield* missing();
    const { objectType, primaryKey } = source;
    const run = Effect.runPromiseWith(yield* Effect.context<never>());
    const read: Read = async (policy) => {
        if (borrowed) {
            const result = await run(borrowed(requestCodec.decode(policy)));
            return resultCodec.encode(result);
        }
        const local = view();
        const reader = { ...bindingReader(local), ir: requestCodec.decode(policy) };
        const check = Effect.flatMap(policyView(reader, local.context), (access) =>
            access.tx.get(objectType, primaryKey)
        );
        return resultCodec.encode(await run(check));
    };
    return read;
});

/** The host requests only the opening row, under the full projected policy. */
export const remoteSnapshot = Effect.fnUntraced(function* (read: Rpc.Stub<Read>) {
    const run = yield* retain(read);
    let row: Promise<string> | undefined;
    const snapshot: ReferenceSnapshot = (policy) =>
        Effect.tryPromise({
            try: async () => {
                row ??= run(requestCodec.encode(policy));
                return resultCodec.decode(await row);
            },
            catch: missing,
        });
    return snapshot;
});
