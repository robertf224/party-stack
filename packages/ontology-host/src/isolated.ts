import {
    BackendError,
    BackendSnapshotSchema,
    ActionReceiptSchema,
    queryHandler,
    watchObjects,
} from "@party-stack/ontology-backend";
import { acquireWatch, objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { egressMethods } from "@party-stack/ontology-spec";
import {
    QueryDocumentSchema,
    SourcedEgressReference,
    SourcedOntologyReference,
} from "@party-stack/ontology-spec/effect";
import { wasmLibrary } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { ExecutionError, type Executor, type Executable } from "@party-stack/runtime";
import { Effect, Schema, Scope, Stream, Exit } from "effect";
import { failure, identity } from "./deployments.js";
import { frame, encodeFrame, decodeFrame } from "./socketFrame.js";
import type { AdapterRequest, BackendAdapter, OntologyView } from "./binding.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
import type {
    EgressReference,
    EffectEgressClient,
    EffectEgressSocket,
    OntologyReference,
    QueryDocument,
    ParentObject,
} from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
type Grant = OntologyReference | EgressReference;
const isGrant = (value: unknown): value is Grant =>
    !!value &&
    typeof value === "object" &&
    (("egress" in value && typeof value.egress === "string") ||
        ("ontology" in value &&
            typeof value.ontology === "string" &&
            "id" in value &&
            typeof value.id === "string"));
type Remote = EffectEgressClient;
interface View {
    readonly egress?: {
        readonly open: (ref: EgressReference) => Effect.Effect<Remote, unknown, Scope.Scope>;
    };
    readonly open: (ref: OntologyReference) => Effect.Effect<View, unknown, Scope.Scope>;
    readonly query?: (doc: QueryDocument, options: { inputs?: Values }) => Effect.Effect<unknown, unknown>;
}
interface Context {
    readonly env: Readonly<Record<string, unknown>>;
    readonly context: Values;
    readonly parentObject: ParentObject | null;
}
const wire = Table.make<unknown>({ name: "ontology-worker" });
const fields = Schema.Record(Schema.String, Schema.Unknown);
const port = Schema.Int;
const message = Schema.Union([
    Schema.Struct({ kind: Schema.Literal("socket"), handle: port, path: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("send"), socket: port, data: frame }),
    Schema.Struct({ kind: Schema.Literal("receive"), socket: port }),
    Schema.Struct({ kind: Schema.Literal("close"), socket: port }),
    Schema.Struct({
        kind: Schema.Literal("open"),
        port,
        slot: Schema.optional(Schema.String),
        reference: Schema.optional(SourcedOntologyReference),
    }),
    Schema.Struct({
        kind: Schema.Literal("egress"),
        port,
        slot: Schema.optional(Schema.String),
        reference: Schema.optional(SourcedEgressReference),
    }),
    Schema.Struct({
        kind: Schema.Literal("query"),
        port,
        document: QueryDocumentSchema,
        inputs: Schema.optional(fields),
    }),
    Schema.Struct({
        kind: Schema.Literal("fetch"),
        handle: port,
        path: Schema.String,
        method: Schema.Literals(egressMethods),
        headers: Schema.Record(Schema.String, Schema.String),
        body: Schema.NullOr(Schema.String),
    }),
]);
const denied = () => new ExecutionError({ reason: "Denied" });
const invalid = () => failure("InvalidResponse", "Invalid response from isolated code.");
const adapt = (
    view: Pick<OntologyView, "open" | "egress"> & Partial<Pick<OntologyView, "backend">>
): View => ({
    open: (ref) => view.open(ref).pipe(Effect.map(adapt)),
    egress: view.egress,
    ...(view.backend && { query: view.backend.query }),
});

// A guest can only address imports actually granted to this invocation.
// Each subsequent query and dispatch still runs through the original host view.
const dispatchFor = (env: Context["env"], root: View, scope: Scope.Scope) => {
    const views: View[] = [root];
    const remotes: Remote[] = [];
    // Handles are local to this invocation and never reused. Closing a socket
    // releases its native transport even if the owning stream stays open.
    const sockets = new Map<number, { peer: EffectEgressSocket; lifetime: Scope.Closeable }>();
    let nextSocket = 0;
    // Unlike the per-pull callback budget, retained capabilities occupy
    // capacity until their scope closes. Reserve before suspending.
    let handles = 0;
    const retain = <A, E, R>(open: Effect.Effect<A, E, R>) =>
        Effect.suspend<A, E | ExecutionError, R>(() => {
            if (handles >= 64) return Effect.fail(denied());
            handles++;
            return open.pipe(
                Effect.onError(() =>
                    Effect.sync(() => {
                        handles--;
                    })
                )
            );
        });
    const execute = Effect.fnUntraced(function* (input: string) {
        const request = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(message)(wire.decode(input)),
            catch: denied,
        });
        if (request.kind === "socket") {
            const remote = remotes[request.handle];
            if (!remote) return yield* denied();
            const lifetime = yield* Scope.fork(scope);
            const peer = yield* retain(remote.webSocket(request.path)).pipe(
                Scope.provide(lifetime),
                Effect.onError(() => Scope.close(lifetime, Exit.void))
            );
            const id = nextSocket++;
            sockets.set(id, { peer, lifetime });
            return id;
        }
        if ("socket" in request) {
            const opened = sockets.get(request.socket);
            if (request.kind === "close") {
                if (opened) {
                    sockets.delete(request.socket);
                    handles--;
                    yield* Scope.close(opened.lifetime, Exit.void);
                }
                return;
            }
            if (!opened) return yield* denied();
            if (request.kind === "send") return yield* opened.peer.send(decodeFrame(request.data));
            const data = yield* opened.peer.receive();
            return data === null ? null : encodeFrame(data);
        }
        if (request.kind === "fetch") {
            const remote = remotes[request.handle];
            if (!remote) return yield* denied();
            const { method, headers, body, path } = request;
            return yield* remote.fetch(path, { method, headers, body });
        }
        const view = views[request.port];
        if (!view) return yield* denied();
        if (request.kind === "query") {
            if (!view.query) return yield* denied();
            return yield* view.query(request.document, { inputs: request.inputs });
        }
        const { slot, reference } = request;
        const handle =
            slot === undefined
                ? reference
                : request.port === 0 && Object.hasOwn(env, slot) && !reference
                  ? env[slot]
                  : undefined;
        if (!isGrant(handle)) return yield* denied();
        if (request.kind === "open") {
            if (!("ontology" in handle)) return yield* denied();
            return views.push(yield* retain(view.open(handle))) - 1;
        }
        if (!("egress" in handle) || !view.egress) return yield* denied();
        return remotes.push(yield* retain(view.egress.open(handle))) - 1;
    });
    return (input: string) =>
        execute(input).pipe(
            Scope.provide(scope),
            Effect.flatMap((value) =>
                Effect.try({
                    try: () => (value instanceof Response ? value : wire.encode(value)),
                    catch: denied,
                })
            ),
            Effect.mapError(denied),
            Effect.catchDefect(() => Effect.fail(denied()))
        );
};

const executionFailure = () =>
    new BackendError({
        kind: "Unavailable",
        operation: "execute",
        message: "Isolated invocation failed.",
        retryable: false,
        actionOutcome: "unknown",
    });
function workerEntry(executor: Executor, code: Executable) {
    const prepare = Effect.fnUntraced(function* (
        client: View,
        { context, parentObject, env }: Context,
        params: Values
    ) {
        const input = yield* Effect.try({
            try: () => wire.encode({ context, parentObject, env, ...params }),
            catch: invalid,
        });
        return { input, dispatch: dispatchFor(env, client, yield* Effect.scope) };
    });
    const decode = (output: string) => Effect.try({ try: () => wire.decode(output), catch: invalid });
    const invoke = (...args: Parameters<typeof prepare>) =>
        Effect.scoped(
            Effect.gen(function* () {
                const { input, dispatch } = yield* prepare(...args);
                const output = yield* executor
                    .invoke(code, "partyInvoke", input, dispatch)
                    .pipe(Effect.mapError(executionFailure));
                return yield* decode(output);
            })
        );
    const stream = (...args: Parameters<typeof prepare>) =>
        Stream.unwrap(
            Effect.map(prepare(...args), ({ input, dispatch }) =>
                executor
                    .stream(code, "partyStream", input, dispatch)
                    .pipe(Stream.mapError(executionFailure), Stream.mapEffect(decode))
            )
        );
    const adapter: BackendAdapter["open"] = (request: AdapterRequest) => {
        const run = (operation: Values) =>
            invoke(adapt(request), request, { ontology: request.ontology, operation });
        return Effect.gen(function* () {
            const types = request.ontology.objectTypes;
            const documents = types.map((type) => objectDocument(objectSubset(type.name)));
            const supported = documents.length
                ? yield* run({ kind: "watches", documents }).pipe(
                      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Boolean))),
                      Effect.catchTag("SchemaError", () => Effect.fail(invalid()))
                  )
                : [];
            if (supported.length !== types.length) return yield* invalid();
            const observed = new Map(
                types.flatMap(({ name }, i) => (supported[i] ? [[name, documents[i]!] as const] : []))
            );
            return {
                // Probe and register the exact same type-wide document. A provider can
                // invalidate a projection without sending its raw rows to another caller.
                watch: observed.size
                    ? watchObjects((selection) => {
                          const document = observed.get(selection.from.source.objectType);
                          if (!document) return;
                          const events = stream(adapt(request), request, {
                              ontology: request.ontology,
                              operation: { kind: "watch", document },
                          });
                          return acquireWatch(events, "ready", "isolated.watch").pipe(
                              Effect.map((rest) =>
                                  rest.pipe(
                                      Stream.mapEffect((event) =>
                                          event === "reset"
                                              ? Effect.succeed("reset" as const)
                                              : event === "invalidate"
                                                ? Effect.void
                                                : Effect.fail(invalid())
                                      )
                                  )
                              )
                          );
                      })
                    : undefined,
                sourceId: identity(["adapter", request.partition, request.node, request.deployment.release]),
                name: request.ontology.id ?? "adapter",
                supportsIdempotency: false,
                query: queryHandler(
                    (document, options) =>
                        run({ kind: "query", document, options }).pipe(
                            Effect.flatMap(Schema.decodeUnknownEffect(fields)),
                            Effect.catchTag("SchemaError", () => Effect.fail(invalid()))
                        ),
                    (document, options) =>
                        run({ kind: "query", document, options }).pipe(
                            Effect.flatMap(Schema.decodeUnknownEffect(BackendSnapshotSchema)),
                            Effect.catchTag("SchemaError", () => Effect.fail(invalid()))
                        )
                ),
                executeFunction: (name, parameters, uploads) =>
                    uploads?.length
                        ? Effect.fail(failure("NotImplemented", "Streaming uploads require a session."))
                        : run({ kind: "function", name, parameters }),
                streamFunction: (name, parameters) =>
                    stream(adapt(request), request, {
                        ontology: request.ontology,
                        operation: { kind: "function", name, parameters },
                    }),
                applyAction: (invocation) =>
                    invocation.attachmentUploads?.length
                        ? Effect.fail(failure("NotImplemented", "Streaming uploads require a session."))
                        : run({ kind: "action", invocation }).pipe(
                              Effect.flatMap(Schema.decodeUnknownEffect(ActionReceiptSchema)),
                              Effect.catchTag("SchemaError", () => Effect.fail(invalid())),
                              Effect.filterOrFail((receipt) => receipt.operationId === invocation.id, invalid)
                          ),
            } satisfies OntologyBackendService;
        });
    };
    return {
        adapter,
        stream: (parameters: Values, api: Context & { ontology: { effect: View } }) =>
            stream(api.ontology.effect, api, { parameters }),
        function: (parameters: Values, api: Context & { ontology: { effect: View } }) =>
            invoke(api.ontology.effect, api, { parameters }),
    };
}

/** Only the host decides to grant code execution. A guest cannot enable a
 * fallback loader or get a caller's private principal or physical partition. */
export const isolatedJavaScript = (executor: Executor): NonNullable<FunctionResolvers["loadJavaScript"]> =>
    Effect.fnUntraced(function* ({ kind, mode, source, stream }) {
        // Workers require Wasm to arrive as a compiled module import.
        // Use the very same directory for inspection and every invocation.
        const modules: Record<string, { wasm: Uint8Array<ArrayBuffer> }> = Object.create(null);
        const implementation = yield* Effect.try({
            try: () =>
                typeof source === "string"
                    ? source
                    : source.wasm
                          .map((encoded) => {
                              const { name, bytes } = wasmLibrary(encoded);
                              modules[name + ".wasm"] = { wasm: bytes };
                              return "import " + name + ' from "./' + name + '.wasm";\n';
                          })
                          .join("") + source.source,
            catch: () => failure("InvalidConfiguration", "Invalid embedded WebAssembly."),
        });
        const names = yield* executor
            .inspect({ kind: "javascript", source: implementation, modules })
            .pipe(
                Effect.mapError(() =>
                    failure("InvalidConfiguration", "Expected a valid isolated JavaScript artifact.")
                )
            );
        const { guestSource } = yield* Effect.promise(() => import("./guestSource.js"));
        const stateful = kind === "actionType" && mode !== "edits";
        const bridge = stateful ? "guestAction" : kind === "adapter" ? "guestAdapter" : "guestFunction";
        const streamed = kind === "adapter" ? "guestAdapterStream" : "guestStream";
        return Object.fromEntries(
            names.map((name) => {
                const code: Executable = {
                    kind: "javascript",
                    modules: { ...modules, "implementation.js": implementation, "guest.js": guestSource },
                    source: `import * as mod from "./implementation.js";
                    import { ${bridge},${streamed} } from "./guest.js";
                    const run=mod[${JSON.stringify(name)}];
                    ${stateful ? "" : "export const partyStream=" + streamed + "(run);"}
                    export const partyInvoke=${bridge}(run);`,
                };
                if (stateful)
                    return [
                        name,
                        (input: string, send: (body: string) => Promise<string | Response>) =>
                            executor
                                .invoke(code, "partyInvoke", input, (body) =>
                                    Effect.tryPromise({ try: () => send(body), catch: denied })
                                )
                                .pipe(Effect.mapError(executionFailure)),
                    ];
                return [
                    name,
                    workerEntry(executor, code)[
                        stream ? "stream" : kind === "adapter" ? "adapter" : "function"
                    ],
                ];
            })
        );
    });
