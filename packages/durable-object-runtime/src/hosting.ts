import { BackendError } from "@party-stack/ontology-backend";
import { deploy, type FunctionResolvers } from "@party-stack/ontology-backend/owned";
import { CurrentModuleBindings, projectOntologyBackend } from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { contractId } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Context, Effect } from "effect";
import {
    openRpc,
    serveImports,
    receiveImports,
    type Imports,
    type RemoteImports,
} from "./hostingBindings.js";
import { claimDurableObjectOntology } from "./identity.js";
import { makeDurableObjectRuntime, type DurableObjectRuntimeOptions } from "./runtime.js";
import type { Provider } from "@party-stack/ontology-host";
import type { ModuleRelease } from "@party-stack/ontology-spec";

/** Only the hosting Worker can call the object. Never reconstruct this envelope
 * from caller headers. The request body remains a streaming ontology RPC. */
type Invocation<I> = {
    readonly objectId: string;
    readonly release: string;
    readonly contract: string;
    readonly context: string;
    readonly imports?: I;
};
export type ObjectInvocation = Invocation<RemoteImports>;
interface ObjectNamespace {
    readonly getByName: (name: string) => {
        readonly id: { toString(): string };
        ontology(request: Request, invocation: Invocation<Imports>): Promise<Response>;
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

/** Pin a provider to a deployed release. The host already authorized
 * this key. Reuse the regular backend protocol including streaming transfers. */
export const durableObjectProvider = (namespace: ObjectNamespace, version: string): Provider => ({
    version,
    open: Effect.fn("DurableObject.provider")(function* ({ partition, context, bindings, ontology }) {
        const stub = namespace.getByName(partition.namespace);
        const invocation: Invocation<Imports> = {
            objectId: stub.id.toString(),
            release: version,
            contract: yield* Effect.try({ try: () => contractId(ontology), catch: mismatch }),
            context: codec.encode(context),
            imports: yield* serveImports(bindings),
        };
        return (yield* openRpc((request) => stub.ontology(request, invocation))).backend;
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
                const imports = invocation.imports ? yield* receiveImports(invocation.imports) : undefined;
                return yield* projectOntologyBackend(
                    {
                        backend,
                        guard: {
                            check: Effect.void,
                            run: (work) => Effect.provideService(work, CurrentModuleBindings, imports),
                        },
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
