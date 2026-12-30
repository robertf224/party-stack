import { Context, Effect, Exit, Schema } from "effect";
import { connectError, type ConnectError } from "../core/errors.js";
import type { ConnectCredentialValues } from "../core/oauthAuthority.js";
import type { ConnectStore, Records } from "../core/store.js";
import type { StateActionContext, ActionTransaction } from "@party-stack/ontology-spec";
import type { Encrypted } from "@party-stack/ontology-spec/values";

const storage = () => connectError("Storage", "Credential storage is unavailable.", true);
const Current = Context.Reference<ActionTransaction | undefined>("@party-stack/connect/decision", {
    defaultValue: () => undefined,
});
/** Nested decisions join their caller. Complete the guest Effect before
 * committing its edits. A rejected or interrupted body must discard them. */
function storeFor(ctx: StateActionContext): ConnectStore {
    const transaction = <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E | ConnectError, R> =>
        Effect.gen(function* () {
            if (yield* Current) return yield* body;
            const run = Effect.runPromiseExitWith(yield* Effect.context<R>());
            let rejected: Exit.Failure<A, E> | undefined;
            const result = yield* Effect.tryPromise({
                try: (signal) =>
                    ctx.transaction(async (tx) => {
                        const exit = await run(Effect.provideService(body, Current, tx), { signal });
                        if (Exit.isFailure(exit)) {
                            rejected = exit;
                            throw new Error("Decision aborted.");
                        }
                        return exit.value;
                    }),
                catch: storage,
            }).pipe(Effect.exit);
            if (rejected) return yield* Effect.failCause(rejected.cause);
            if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
            return result.value;
        });
    const use = <A>(run: (tx: ActionTransaction) => Promise<A>) =>
        transaction(
            Effect.gen(function* () {
                const tx = yield* Current;
                if (!tx) return yield* storage();
                return yield* Effect.tryPromise({ try: () => run(tx), catch: storage });
            })
        );
    // The host validates writes using the installed ontology. Reads are
    // projected for the authenticated actor by the action's ordinary policy.
    return {
        transaction,
        get: (name, id) => use(async (tx) => (await tx.get(name, id)) as Records[typeof name] | undefined),
        load: (name, query) => use(async (tx) => (await tx.query(name, query)) as Records[typeof name][]),
        put: (name, row) => use((tx) => tx.put(name, row)),
        delete: (name, id) => use((tx) => tx.delete(name, id)),
    };
}
export function state(ctx: StateActionContext) {
    const values: ConnectCredentialValues = {
        encrypt: <A, I>(schema: Schema.Codec<A, I>, value: A) =>
            Schema.encodeEffect(schema)(value).pipe(
                Effect.flatMap((encoded) =>
                    Effect.tryPromise({
                        try: async () => (await ctx.encrypted.encrypt(encoded)) as unknown as Encrypted<A>,
                        catch: storage,
                    })
                )
            ),
        decrypt: <A, I>(schema: Schema.Codec<A, I>, handle: Encrypted<A>) =>
            Effect.tryPromise({ try: () => ctx.encrypted.decrypt(handle), catch: storage }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(schema))
            ),
        // The ciphertext itself is stored on the object. Replacing or deleting
        // the property removes it, without a second credential cache to evict.
        evict: () => Effect.void,
    };
    return { values, store: storeFor(ctx), now: Effect.promise(() => ctx.now()), waitFor: ctx.waitFor };
}
