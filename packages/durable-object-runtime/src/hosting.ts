import { BackendError } from "@party-stack/ontology-backend";
import { deploy, type FunctionResolvers } from "@party-stack/ontology-backend/owned";
import { projectOntologyBackend } from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpBackend, makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { contractId } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Context, Effect } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { claimDurableObjectOntology } from "./identity.js";
import { makeDurableObjectRuntime, type DurableObjectRuntimeOptions } from "./runtime.js";
import type { Provider } from "@party-stack/ontology-host";
import type { ModuleRelease } from "@party-stack/ontology-spec";

/** Only the hosting Worker can call the object. Never reconstruct this envelope
 * from caller headers. The request body remains a streaming ontology RPC. */
export interface ObjectInvocation {
    readonly objectId: string;
    readonly release: string;
    readonly contract: string;
    readonly context: string;
}
interface ObjectNamespace {
    readonly getByName: (name: string) => {
        readonly id: { toString(): string };
        ontology(request: Request, invocation: ObjectInvocation): Promise<Response>;
    };
}
const caller = Context.Reference<ObjectInvocation | undefined>(
    "@party-stack/durable-object-runtime/Invocation",
    { defaultValue: () => undefined }
);
const codec = Table.make<Record<string, unknown>>({ name: "object-invocation" });
const mismatch = () =>
    new BackendError({
        operation: "object.bind",
        kind: "SourceMismatch",
        retryable: false,
        message: "Unexpected Durable Object, release or ontology contract.",
        actionOutcome: "not-committed",
    });

/** Pin a provider to a deployed leaf release. The host already authorized
 * this key. Reuse the regular backend protocol including streaming transfers. */
export const durableObjectProvider = (namespace: ObjectNamespace, version: string): Provider => ({
    version,
    open: Effect.fn("DurableObject.provider")(function* ({ partition, context, bindings, ontology }) {
        if (Object.keys(bindings).length)
            return yield* new BackendError({
                operation: "object.bind",
                kind: "InvalidConfiguration",
                retryable: false,
                message: "A remote leaf cannot receive in-process module bindings.",
            });
        const stub = namespace.getByName(partition.namespace);
        const invocation: ObjectInvocation = {
            objectId: stub.id.toString(),
            release: version,
            contract: yield* Effect.try({ try: () => contractId(ontology), catch: mismatch }),
            context: codec.encode(context),
        };
        // Always dispatch through the selected RPC stub, including follow-up
        // calls made outside the scope in which the HTTP client was created.
        const request: typeof globalThis.fetch = (input, init) =>
            stub.ontology(new Request(input, init), invocation);
        const client = yield* Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer);
        const http = HttpClient.transformResponse(client, (response) =>
            Effect.provideService(response, FetchHttpClient.Fetch, request)
        );
        return yield* makeOntologyHttpBackend({ url: "https://object.invalid/rpc" }).pipe(
            Effect.provideService(HttpClient.HttpClient, http)
        );
    }),
});

export interface DurableObjectEndpointOptions extends Omit<
    DurableObjectRuntimeOptions,
    "owner" | "namespace"
> {
    /** Use state.id.toString(). No user-controlled string selects local storage. */
    readonly objectId: string;
    readonly release: ModuleRelease;
    readonly functions?: FunctionResolvers;
    readonly enableRealtime?: boolean;
}

/** One installed authority per object. Activate the trusted release on a cold
 * start, even when the first event is an alarm. No actor is retained in storage. */
export const makeDurableObjectEndpoint = Effect.fn("DurableObject.endpoint")(function* (
    options: DurableObjectEndpointOptions
) {
    const { release, objectId } = options;
    const ir = release.manifest.ontology;
    if (!ir.id || !objectId) return yield* mismatch();
    const contract = yield* Effect.try({ try: () => contractId(ir), catch: mismatch });
    const runtime = yield* makeDurableObjectRuntime({
        ...options,
        owner: objectId,
        namespace: ir.id,
    });
    yield* claimDurableObjectOntology(runtime.tables, ir.id);
    const installed = yield* deploy(release, {
        ...options.functions,
        ownerLiveness: exclusiveOwnerLiveness(options.storage),
    }).pipe(Effect.provideService(Runtime, runtime));
    const backend = yield* installed.open;
    const server = yield* makeOntologyServer({
        enableRealtime: options.enableRealtime,
        bind: () =>
            Effect.gen(function* () {
                const invocation = yield* caller;
                if (
                    !invocation ||
                    invocation.objectId !== objectId ||
                    invocation.release !== installed.id ||
                    invocation.contract !== contract
                )
                    return yield* mismatch();
                const context = yield* Effect.try({
                    try: () => codec.decode(invocation.context),
                    catch: mismatch,
                });
                return yield* projectOntologyBackend(
                    {
                        backend,
                        context,
                        ir,
                        surface: ir.policy ? undefined : ir,
                    },
                    "owned"
                );
            }),
    });
    const handle = yield* makeOntologyHttpHandler(server);
    yield* runtime.scheduler.start;
    return {
        ontology: (request: Request, invocation: ObjectInvocation) =>
            handle(request, Context.make(caller, invocation)),
        alarm: runtime.scheduler.wake,
    };
});
