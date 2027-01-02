import {
    BackendError,
    QueryResultSchema,
    queryData,
    ActionReceiptSchema,
    requestBudget,
    watchObjects,
} from "@party-stack/ontology-backend";
import { attachmentReader, runHandlerQuery } from "@party-stack/ontology-backend/owned";
import { objectDocument } from "@party-stack/ontology-backend/query";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { QueryDocumentSchema, SourcedOntologyReference } from "@party-stack/ontology-spec/effect";
import {
    wasmLibrary,
    attachmentReadCommand,
    dispatchAttachment,
    networkCommand,
    networkPort,
    type GuestSend,
} from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { ExecutionError, type Executor, type Executable } from "@party-stack/runtime";
import { Effect, Schema, Scope, Stream } from "effect";
import { checkedDefinition } from "./adapterResult.js";
import { failure, identity } from "./deployments.js";
import { watchGroup, type WatchCommand } from "./watchGroup.js";
import type { AdapterRequest, BackendAdapter, OntologyView } from "./binding.js";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
import type {
    EgressReference,
    EffectEgressClient,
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
    readonly attachments?: import("@party-stack/ontology-spec").EffectAttachmentReader;
    readonly egress?: {
        readonly open: (ref: EgressReference) => Effect.Effect<Remote, unknown, Scope.Scope>;
    };
    readonly open?: (ref: OntologyReference) => Effect.Effect<View, unknown, Scope.Scope>;
    readonly query?: (doc: QueryDocument, options: { inputs?: Values }) => Effect.Effect<unknown, unknown>;
}
interface Context {
    readonly env: Readonly<Record<string, unknown>>;
    readonly user?: string | number;
    readonly session: Values;
    readonly parentObject: ParentObject | null;
}
const wire = Table.make<unknown>({ name: "ontology-worker" });
const fields = Schema.Record(Schema.String, Schema.Unknown);
const port = Schema.Int;
const activation = Schema.Struct({
    definition: Schema.optional(Schema.Unknown),
    maxConcurrentRequests: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    watches: Schema.Array(Schema.Boolean),
});
const message = Schema.Union([
    attachmentReadCommand,
    Schema.Struct({ kind: Schema.Literal("nextWatch") }),
    networkCommand,
    Schema.Struct({
        kind: Schema.Literal("open"),
        port,
        slot: Schema.optional(Schema.String),
        reference: Schema.optional(SourcedOntologyReference),
    }),
    Schema.Struct({
        kind: Schema.Literal("query"),
        port,
        document: QueryDocumentSchema,
        inputs: Schema.optional(fields),
    }),
]);
const denied = () => new ExecutionError({ reason: "Denied" });
const invalid = () => failure("InvalidResponse", "Invalid response from isolated code.");
// Local artifacts and isolated artifacts receive the same public operations.
// Only the host sees the installation, principal, partition or raw backend.
export function adapterEnvironment({
    user,
    session,
    parentObject,
    definition,
    env,
    open,
    egress,
}: AdapterRequest) {
    const follow =
        (next: OntologyView["open"]) =>
        (ref: OntologyReference): Effect.Effect<View, BackendError, Scope.Scope> =>
            Effect.gen(function* () {
                const view = yield* next(ref);
                return Object.freeze({
                    attachments: attachmentReader(view.backend.attachments, yield* Effect.scope),
                    open: follow(view.open),
                    egress: view.egress ?? {
                        open: () => Effect.fail(failure("NotFound", "Resource not found.")),
                    },
                    query: (document: Parameters<typeof runHandlerQuery>[2], options?: { inputs?: Values }) =>
                        runHandlerQuery(
                            view.ir,
                            (doc, settings) => queryData(view.backend, doc, settings),
                            document,
                            options
                        ),
                });
            });
    return Object.freeze({ user, session, parentObject, definition, env, egress, open: follow(open) });
}

// A guest can only address imports actually granted to this invocation.
// Each subsequent query and dispatch still runs through the original host view.
const dispatchFor = (
    env: Context["env"],
    root: View,
    scope: Scope.Scope,
    next?: Effect.Effect<WatchCommand>
) => {
    const views: View[] = [root];
    const { dispatch, retain } = networkPort<unknown>(scope, denied, ({ port, slot, reference }) => {
        const view = views[port];
        const handle = slot === undefined ? reference : Object.hasOwn(env, slot) ? env[slot] : undefined;
        if (!view?.egress || !isGrant(handle) || !("egress" in handle)) return Effect.fail(denied());
        return view.egress.open(handle);
    });
    const execute = Effect.fnUntraced(function* (input: string, body?: ReadableStream<Uint8Array>) {
        const request = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(message)(wire.decode(input)),
            catch: denied,
        });
        if (body && request.kind !== "fetch") return yield* denied();
        if (request.kind === "nextWatch") return yield* next ?? Effect.fail(denied());
        if (request.kind === "egress" || "socket" in request || "handle" in request)
            return yield* dispatch(request, body);
        const view = views[request.port];
        if (!view) return yield* denied();
        if (request.kind === "attachment.open" || request.kind === "attachment.metadata") {
            if (!view.attachments) return yield* denied();
            return yield* dispatchAttachment(view.attachments, request);
        }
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
        if (!view.open || !isGrant(handle)) return yield* denied();
        if (!("ontology" in handle)) return yield* denied();
        return views.push(yield* retain(view.open(handle))) - 1;
    });
    return (input: string, body?: ReadableStream<Uint8Array>) =>
        execute(input, body).pipe(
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
        { user, session, parentObject, env }: Context,
        params: Values,
        next?: Effect.Effect<WatchCommand>
    ) {
        const input = yield* Effect.try({
            try: () =>
                wire.encode({
                    user,
                    session,
                    parentObject,
                    env,
                    ...(!client.open && { snapshot: true }),
                    ...params,
                }),
            catch: invalid,
        });
        return { input, dispatch: dispatchFor(env, client, yield* Effect.scope, next) };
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
        const environment = adapterEnvironment(request);
        return Effect.gen(function* () {
            const opened = yield* invoke(environment, request, {
                ontology: request.definition,
                operation: { kind: "open", dynamic: !!request.dynamic },
            }).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(activation)),
                Effect.catchTag("SchemaError", () => Effect.fail(invalid()))
            );
            const ontology = request.dynamic
                ? yield* checkedDefinition(opened.definition, request.definition.id!)
                : request.definition;
            // Finite invocations can run in different workers. Their permits
            // belong to the active instance, including through a replica.
            const requests = requestBudget(opened.maxConcurrentRequests);
            const run = (operation: Values) =>
                requests.run(invoke(environment, request, { ontology, operation }));
            const types = ontology.objectTypes;
            if (opened.watches.length !== types.length) return yield* invalid();
            const observed = new Map(
                types.flatMap(({ name }, i) =>
                    opened.watches[i] ? [[name, objectDocument(objectSubset(name))] as const] : []
                )
            );
            const start = observed.size
                ? yield* watchGroup((next) =>
                      stream(environment, request, { ontology, operation: { kind: "watch" } }, next)
                  )
                : undefined;
            const backend = {
                requestBudget: requests,
                watch: start
                    ? watchObjects((selection) => {
                          const document = observed.get(selection.from.source.objectType);
                          return document && start(document);
                      })
                    : undefined,
                sourceId: identity(["adapter", request.partition, request.node, request.deployment.release]),
                name: ontology.id ?? "adapter",
                supportsIdempotency: false,
                execute: (document, options) =>
                    run({ kind: "query", document, options }).pipe(
                        Effect.flatMap(Schema.decodeUnknownEffect(QueryResultSchema)),
                        Effect.catchTag("SchemaError", () => Effect.fail(invalid()))
                    ),
                executeFunction: (name, parameters, uploads) =>
                    uploads?.length
                        ? Effect.fail(failure("NotImplemented", "Streaming uploads require a session."))
                        : run({ kind: "function", name, parameters }),
                streamFunction: (name, parameters) =>
                    stream(environment, request, {
                        ontology,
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
            return request.dynamic
                ? { definition: { kind: "static" as const, ir: ontology }, backend }
                : backend;
        });
    };
    return {
        adapter,
        stream: (parameters: Values, api: Context & { effect: View }) =>
            stream(api.effect, api, { parameters }),
        function: (parameters: Values, api: Context & { effect: View }) =>
            invoke(api.effect, api, { parameters }),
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
        const stateful = kind === "egress" || (kind === "actionType" && mode !== "edits");
        const bridge =
            kind === "egress"
                ? "guestEgress"
                : stateful
                  ? "guestAction"
                  : kind === "adapter"
                    ? "guestAdapter"
                    : "guestFunction";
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
                        (input: string, send: GuestSend) =>
                            executor
                                .invoke(code, "partyInvoke", input, (body, upload) =>
                                    Effect.tryPromise({ try: () => send(body, upload), catch: denied })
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
