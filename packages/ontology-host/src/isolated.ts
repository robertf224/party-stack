import {
    BackendError,
    BackendSnapshotSchema,
    ActionReceiptSchema,
    queryHandler,
} from "@party-stack/ontology-backend";
import { egressMethods } from "@party-stack/ontology-spec";
import {
    QueryDocumentSchema,
    SourcedEgressReference,
    SourcedOntologyReference,
} from "@party-stack/ontology-spec/effect";
import { Table } from "@party-stack/ontology-storage/tables";
import { ExecutionError, type Executor, type Executable } from "@party-stack/runtime";
import { Effect, Schema, Scope } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { failure, identity } from "./deployments.js";
import type { AdapterRequest, BackendAdapter, OntologyView } from "./binding.js";
import type { FunctionResolvers } from "@party-stack/ontology-backend/owned";
import type {
    EgressReference,
    EgressRequest,
    OntologyReference,
    QueryDocument,
    ParentObject,
} from "@party-stack/ontology-spec";

type Values = Record<string, unknown>;
type Grant = OntologyReference | EgressReference;
interface Remote {
    readonly fetch: (path: string, options: EgressRequest) => Effect.Effect<Response, unknown>;
}
interface View {
    readonly egress?: {
        readonly open: (ref: EgressReference) => Effect.Effect<Remote, unknown, Scope.Scope>;
    };
    readonly open: (ref: OntologyReference) => Effect.Effect<View, unknown, Scope.Scope>;
    readonly query?: (doc: QueryDocument, options: { inputs?: Values }) => Effect.Effect<unknown, unknown>;
}
interface Context {
    readonly env: Readonly<Record<string, Grant>>;
    readonly context: Values;
    readonly parentObject: ParentObject | null;
}
const wire = Table.make<unknown>({ name: "ontology-worker" });
const fields = Schema.Record(Schema.String, Schema.Unknown);
const port = Schema.Int;
const message = Schema.Union([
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
    const execute = Effect.fnUntraced(function* (input: string) {
        const request = yield* Effect.try({
            try: () => Schema.decodeUnknownSync(message)(wire.decode(input)),
            catch: denied,
        });
        if (request.kind === "fetch") {
            const remote = remotes[request.handle];
            if (!remote) return yield* denied();
            const { method, headers, body, path } = request;
            const response = yield* remote.fetch(path, { method, headers, body });
            const data = yield* Effect.tryPromise({ try: () => readResponse(response), catch: denied });
            return { status: response.status, body: data, headers: Object.fromEntries(response.headers) };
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
        if (!handle) return yield* denied();
        if (request.kind === "open") {
            if (!("ontology" in handle)) return yield* denied();
            return views.push(yield* view.open(handle)) - 1;
        }
        if (!("egress" in handle) || !view.egress) return yield* denied();
        return remotes.push(yield* view.egress.open(handle)) - 1;
    });
    return (input: string) =>
        execute(input).pipe(
            Scope.provide(scope),
            Effect.flatMap((value) => Effect.try({ try: () => wire.encode(value), catch: denied })),
            Effect.mapError(denied),
            Effect.catchDefect(() => Effect.fail(denied()))
        );
};

// The initial port is finite. Bound streaming bodies before buffering or encoding.
async function readResponse(response: Response) {
    if (!response.body) return null;
    const reader = response.body.getReader();
    try {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
            const value = await reader.read();
            if (value.done) break;
            size += value.value.byteLength;
            if (size > 512 * 1024) throw new Error("Response exceeds worker port limit.");
            chunks.push(value.value);
        }
        const data = new Uint8Array(size);
        let at = 0;
        for (const chunk of chunks) {
            data.set(chunk, at);
            at += chunk.byteLength;
        }
        return Base64.encode(data);
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}

function workerEntry(executor: Executor, code: Executable) {
    const invoke = (client: View, { context, parentObject, env }: Context, params: Values) =>
        Effect.scoped(
            Effect.gen(function* () {
                const input = yield* Effect.try({
                    try: () => wire.encode({ context, parentObject, env, ...params }),
                    catch: invalid,
                });
                const output = yield* executor
                    .invoke(code, "partyInvoke", input, dispatchFor(env, client, yield* Effect.scope))
                    .pipe(
                        Effect.mapError(
                            () =>
                                new BackendError({
                                    kind: "Unavailable",
                                    operation: "execute",
                                    message: "Isolated invocation failed.",
                                    retryable: false,
                                    actionOutcome: "unknown",
                                })
                        )
                    );
                return yield* Effect.try({ try: () => wire.decode(output), catch: invalid });
            })
        );
    const adapter: BackendAdapter["open"] = (request: AdapterRequest) => {
        const run = (operation: Values) =>
            invoke(adapt(request), request, { ontology: request.ontology, operation });
        return Effect.succeed({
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
            applyAction: (invocation) =>
                invocation.attachmentUploads?.length
                    ? Effect.fail(failure("NotImplemented", "Streaming uploads require a session."))
                    : run({ kind: "action", invocation }).pipe(
                          Effect.flatMap(Schema.decodeUnknownEffect(ActionReceiptSchema)),
                          Effect.catchTag("SchemaError", () => Effect.fail(invalid())),
                          Effect.filterOrFail((receipt) => receipt.operationId === invocation.id, invalid)
                      ),
        });
    };
    return {
        adapter,
        function: (parameters: Values, api: Context & { ontology: { effect: View } }) =>
            invoke(api.ontology.effect, api, { parameters }),
    };
}

/** Only the host decides to grant code execution. A guest cannot enable a
 * fallback loader or get a caller's private principal or physical partition. */
export const isolatedJavaScript = (executor: Executor): NonNullable<FunctionResolvers["loadJavaScript"]> =>
    Effect.fnUntraced(function* ({ kind, source }) {
        const names = yield* executor
            .inspect({ kind: "javascript", source })
            .pipe(
                Effect.mapError(() =>
                    failure("InvalidConfiguration", "Expected a valid isolated JavaScript artifact.")
                )
            );
        const { guestSource } = yield* Effect.promise(() => import("./guestSource.js"));
        const bridge = kind === "adapter" ? "guestAdapter" : "guestFunction";
        return Object.fromEntries(
            names.map((name) => {
                const code: Executable = {
                    kind: "javascript",
                    modules: { "implementation.js": source, "guest.js": guestSource },
                    source: `import * as mod from "./implementation.js";
                    import { ${bridge} } from "./guest.js";
                    export const partyInvoke=${bridge}(mod[${JSON.stringify(name)}]);`,
                };
                return [name, workerEntry(executor, code)[kind]];
            })
        );
    });
