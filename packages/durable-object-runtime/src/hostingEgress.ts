import { BackendError } from "@party-stack/ontology-backend";
import { Context, Effect, Exit, Scope } from "effect";
import { remoteSnapshot, retain, snapshotReader, type Read } from "./hostingSnapshot.js";
import type {
    CurrentInvocation,
    EgressImport,
    OntologyView,
    OpenEgress,
    ReferenceSnapshot,
} from "@party-stack/ontology-backend/owned";
import type {
    HttpMethod,
    WebSocketMessage,
    EffectWebSocketChannel,
    EgressReference,
    EgressRequest,
    OntologyReference,
} from "@party-stack/ontology-spec";

type Invocation = NonNullable<Effect.Success<typeof CurrentInvocation>>;
/** Relative to this invocation's private dependency graph. A remote client
 * can only traverse the same references it could have opened locally. */
export interface ImportedPath {
    readonly first: string | OntologyReference;
    readonly rest: readonly OntologyReference[];
}
type Target =
    | { readonly slot: string; readonly serviceAction?: string }
    | { readonly ref: EgressReference; readonly via?: ImportedPath };
type Failure =
    | "Unavailable"
    | "InvalidRequest"
    | "SessionExpired"
    | "NotFound"
    | "Unauthenticated"
    | "ViewReplaced"
    | "InvalidConfiguration";
const failure = (kind: Failure) =>
    new BackendError({
        operation: "object.egress",
        kind,
        message: "Egress grant unavailable.",
        retryable: false,
    });
const failed = () => failure("Unavailable");
const deny = () => failure("NotFound");
function sanitize(error: BackendError): Failure {
    switch (error.kind) {
        case "InvalidRequest":
        case "SessionExpired":
        case "NotFound":
        case "Unauthenticated":
        case "ViewReplaced":
        case "InvalidConfiguration":
            return error.kind;
        default:
            return "Unavailable";
    }
}
// Keep the native socket at its issuing Worker. Only bounded application
// frames cross this private RPC. A string failure cannot be confused with
// a text message carrying the same contents.
interface RemoteSocket {
    send(message: WebSocketMessage, read?: Rpc.Stub<Read>): Promise<void | Failure>;
    receive(read?: Rpc.Stub<Read>): Promise<{ message: WebSocketMessage | null } | Failure>;
    close(): Promise<void>;
}
interface RemoteClient {
    check(read?: Rpc.Stub<Read>): Promise<void | Failure>;
    webSocket(path: string, read?: Rpc.Stub<Read>): Promise<RemoteSocket | Failure>;
    send(path: string, request: Request, read?: Rpc.Stub<Read>): Promise<Response | Failure>;
    close(): Promise<void>;
}
export type Open = (target: Target, read?: Rpc.Stub<Read>) => Promise<RemoteClient | Failure>;
export type EgressBindings<F = Open> = {
    readonly fixed: readonly string[];
    readonly issuers?: Readonly<Record<string, string>>;
    readonly open: F;
};
export type RemoteEgress = EgressBindings<Rpc.Stub<Open>>;

const select = Effect.fnUntraced(function* (owner: Invocation, target: Target, read?: ReferenceSnapshot) {
    if ("slot" in target) {
        const fixed = owner.egress && Object.hasOwn(owner.egress, target.slot) && owner.egress[target.slot];
        return yield* fixed ? fixed(target.serviceAction) : Effect.fail(deny());
    }
    const { ref, via } = target;
    if (!via) return yield* owner.openEgress?.(ref, read) ?? Effect.fail(deny());
    const { first, rest } = via;
    const start =
        typeof first === "string"
            ? Object.hasOwn(owner.imports, first) && owner.imports[first]?.fixed?.resolve
            : owner.open?.(first, read);
    if (!start) return yield* deny();
    let view = yield* start;
    for (const child of rest) view = yield* view.open(child);
    return yield* view.egress?.open(ref) ?? Effect.fail(deny());
});

// A source callback belongs to the RPC currently executing. Passing the
// opening call's stub into a later dispatch can block on a completed request.
// Bind it to the fiber so overlapping sends never see each other's reader.
const currentRead = Context.Reference<ReferenceSnapshot | undefined>(
    "@party-stack/durable-object-runtime/EgressRead",
    { defaultValue: () => undefined }
);
const readRow: ReferenceSnapshot = (policy) =>
    Effect.flatMap(currentRead, (read) => (read ? read(policy) : Effect.fail(deny())));

// One RPC may check the parent several times as it descends. Borrow the
// transaction once per RPC, then discard that snapshot before the next send.
function withSnapshot(read?: Rpc.Stub<Read>) {
    return <A, E>(effect: Effect.Effect<A, E>) =>
        read
            ? Effect.scoped(
                  Effect.flatMap(remoteSnapshot(read), (row) =>
                      Effect.provideService(effect, currentRead, row)
                  )
              )
            : Effect.provideService(effect, currentRead, undefined);
}

/** Only the Worker holding this host invocation can mint a callback.
 * Every use still rechecks the original view, policy and deployment.
 * The returned functions close over a scoped host client, never its credentials. */
export const serveEgress: (invocation: Invocation) => Effect.Effect<EgressBindings, never, Scope.Scope> =
    Effect.fnUntraced(function* (invocation: Invocation) {
        const run = Effect.runPromiseWith(yield* Effect.context<Scope.Scope>());
        const open: Open = (target, read) =>
            run(
                Effect.gen(function* () {
                    const lifetime = yield* Scope.fork(yield* Effect.scope);
                    const release = Scope.close(lifetime, Exit.void);
                    const acquire = select(invocation, target, readRow).pipe(
                        Scope.provide(lifetime),
                        withSnapshot(read),
                        Effect.onExit((exit) => (Exit.isFailure(exit) ? release : Effect.void))
                    );
                    const result = yield* Effect.result(acquire);
                    if (result._tag === "Failure") return sanitize(result.failure);
                    const client: RemoteClient = {
                        check: (snapshot) =>
                            run(
                                result.success.check.pipe(
                                    withSnapshot(snapshot),
                                    Effect.catch((error) => Effect.succeed(sanitize(error)))
                                )
                            ),
                        webSocket: (path, snapshot) =>
                            run(
                                Effect.gen(function* () {
                                    const channel = yield* Scope.fork(lifetime);
                                    const finish = Scope.close(channel, Exit.void);
                                    const opened = yield* Effect.result(
                                        result.success.webSocket(path).pipe(
                                            Scope.provide(channel),
                                            withSnapshot(snapshot),
                                            Effect.onExit((exit) =>
                                                Exit.isFailure(exit) ? finish : Effect.void
                                            )
                                        )
                                    );
                                    if (opened._tag === "Failure") return sanitize(opened.failure);
                                    const socket = opened.success;
                                    const use = <A>(
                                        effect: Effect.Effect<A, BackendError>,
                                        read?: Rpc.Stub<Read>
                                    ) =>
                                        run(
                                            effect.pipe(
                                                withSnapshot(read),
                                                Effect.catch((error) => Effect.succeed(sanitize(error)))
                                            )
                                        );
                                    return {
                                        send: (message, read) => use(socket.send(message), read),
                                        receive: (read) =>
                                            use(
                                                Effect.map(socket.receive(), (message) => ({ message })),
                                                read
                                            ),
                                        close: () => run(finish),
                                    } satisfies RemoteSocket;
                                })
                            ),
                        send: (path, request, snapshot) =>
                            run(
                                result.success
                                    .fetch(path, {
                                        method: request.method as HttpMethod,
                                        headers: request.headers,
                                        body: request.body,
                                        signal: request.signal,
                                    })
                                    .pipe(
                                        withSnapshot(snapshot),
                                        Effect.catch((error) => Effect.succeed(sanitize(error)))
                                    )
                            ),
                        close: () => run(release),
                    };
                    return client;
                })
            );
        return {
            fixed: Object.keys(invocation.egress ?? {}),
            issuers: { ...invocation.egressIssuers },
            open,
        } satisfies EgressBindings;
    });

/** The envelope transports headers, body and cancellation. The host validates
 * the original path before URL normalization and supplies the only destination. */
function envelope(init?: EgressRequest) {
    return new Request("https://object.invalid/", {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        signal: init?.signal,
    });
}

function release(handle: Failure | { close(): PromiseLike<unknown>; [Symbol.dispose](): void }) {
    return typeof handle === "string"
        ? Effect.void
        : Effect.promise(async () => {
              try {
                  await handle.close();
              } catch {
                  // The parent scope also owns cleanup on disconnect.
              } finally {
                  handle[Symbol.dispose]();
              }
          });
}

export const receiveEgress = Effect.fnUntraced(function* (view: () => OntologyView, bindings?: RemoteEgress) {
    const remote = bindings && (yield* retain(bindings.open));
    const open = Effect.fnUntraced(function* (target: Target, borrowed?: ReferenceSnapshot) {
        if (!remote) return yield* deny();
        // Only an opening row on this very object needs a callback. The
        // Worker owns and rechecks every subsequent hop on an imported view.
        const root = "slot" in target ? undefined : target.via ? target.via.first : target.ref;
        const read =
            root && typeof root !== "string" ? yield* snapshotReader(view, root.source, borrowed) : undefined;
        const handle = yield* Effect.acquireRelease(
            Effect.tryPromise({ try: async () => await remote(target, read), catch: failed }),
            release
        );
        if (typeof handle === "string") return yield* failure(handle);
        return Object.freeze({
            check: Effect.tryPromise({ try: async () => await handle.check(read), catch: failed }).pipe(
                Effect.flatMap((value) =>
                    typeof value === "string" ? Effect.fail(failure(value)) : Effect.void
                )
            ),
            webSocket: (path: string) =>
                Effect.gen(function* () {
                    const channel = yield* Effect.acquireRelease(
                        Effect.tryPromise({
                            try: async () => await handle.webSocket(path, read),
                            catch: failed,
                        }),
                        release,
                        { interruptible: true }
                    );
                    if (typeof channel === "string") return yield* failure(channel);
                    const socket: EffectWebSocketChannel<BackendError> = {
                        send: (message) =>
                            Effect.tryPromise({
                                try: async () => await channel.send(message, read),
                                catch: failed,
                            }).pipe(
                                Effect.flatMap((value) =>
                                    typeof value === "string" ? Effect.fail(failure(value)) : Effect.void
                                )
                            ),
                        receive: () =>
                            Effect.tryPromise({
                                try: async () => await channel.receive(read),
                                catch: failed,
                            }).pipe(
                                Effect.flatMap((value) =>
                                    typeof value === "string"
                                        ? Effect.fail(failure(value))
                                        : Effect.succeed(value.message)
                                )
                            ),
                        close: () =>
                            Effect.tryPromise({
                                try: async () => {
                                    await channel.close();
                                },
                                catch: failed,
                            }),
                    };
                    return Object.freeze(socket);
                }),
            fetch: (path: string, init?: EgressRequest) =>
                Effect.tryPromise({
                    try: async () => await handle.send(path, envelope(init), read),
                    catch: failed,
                }).pipe(
                    Effect.flatMap((value) =>
                        typeof value === "string" ? Effect.fail(failure(value)) : Effect.succeed(value)
                    )
                ),
        });
    });
    const egress: Record<string, EgressImport> = Object.fromEntries(
        (bindings?.fixed ?? []).map((slot) => [
            slot,
            (serviceAction?: string) => open({ slot, serviceAction }),
        ])
    );
    const openEgress: OpenEgress = (ref, borrowed) => open({ ref }, borrowed);
    const forView = (via: ImportedPath, borrowed?: ReferenceSnapshot): OntologyView["egress"] =>
        remote ? { open: (ref) => open({ ref, via }, borrowed) } : undefined;
    return { egress: Object.freeze(egress), egressIssuers: bindings?.issuers, openEgress, forView };
});
