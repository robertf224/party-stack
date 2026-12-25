import { BackendError } from "@party-stack/ontology-backend";
import { deploy, type FunctionResolvers } from "@party-stack/ontology-backend/owned";
import { CurrentInvocation, projectOntologyBackend } from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import {
    immutableDefinition,
    networkContract,
    type ModuleRelease,
    type ParentObject,
} from "@party-stack/ontology-spec";
import { referenceTargets, networkTargets } from "@party-stack/ontology-spec/utils";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { contractId, satisfiesModuleVersion } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { Runtime } from "@party-stack/runtime";
import { Context, Effect } from "effect";
import {
    openRpc,
    serveImports,
    receiveImports,
    type Follow,
    type Imports,
    type RemoteImports,
} from "./hostingBindings.js";
import { claimDurableObjectOntology } from "./identity.js";
import { makeDurableObjectRuntime, type DurableObjectRuntimeOptions } from "./runtime.js";
import type { NetworkBindings, RemoteNetworks } from "./hostingNetworks.js";
import type { BackendAdapter, BoundOntology } from "@party-stack/ontology-host";

/** Only the hosting Worker can call the object. Never reconstruct this envelope
 * from caller headers. The request body remains a streaming ontology RPC. */
type Invocation<I, F = Follow, N = NetworkBindings> = {
    readonly objectId: string;
    readonly parentObject: ParentObject | null;
    readonly release: string;
    readonly contract: string;
    readonly context: string;
    readonly receiptScope: string;
    readonly receiptAccess: string;
    readonly imports?: I;
    readonly follow?: F;
    readonly network?: N;
};
export type ObjectInvocation = Invocation<RemoteImports, Rpc.Stub<Follow>, RemoteNetworks>;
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

/** Pin a provider to a deployed release. The host already resolved
 * this key. Reuse the regular backend protocol including streaming transfers. */
export const durableObjectProvider = (namespace: ObjectNamespace, version: string): BackendAdapter => ({
    version,
    open: Effect.fn("DurableObject.provider")(function* ({ partition, context, ontology }) {
        const handler = yield* CurrentInvocation;
        if (!handler) return yield* mismatch();
        const stub = namespace.getByName(partition.namespace);
        const invocation: Invocation<Imports> = {
            objectId: stub.id.toString(),
            parentObject: handler.parentObject ?? null,
            receiptScope: handler.receiptScope,
            receiptAccess: handler.receiptAccess,
            release: version,
            contract: yield* Effect.try({ try: () => contractId(ontology), catch: mismatch }),
            context: codec.encode(context),
            ...(yield* serveImports(networkTargets(ontology).size > 0)),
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
    const sourced = referenceTargets(ir);
    const declared = new Map(Object.entries(release.manifest.imports ?? {}));
    const fixed = [...declared].filter(([, entry]) => entry.contract === networkContract).map(([key]) => key);
    const requiresNetwork = fixed.length > 0 || networkTargets(ir).size > 0;
    const expected = [
        ...new Set([...sourced, ...[...declared.keys()].filter((slot) => !fixed.includes(slot))]),
    ];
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
                    !invocation.receiptScope ||
                    !invocation.receiptAccess ||
                    invocation.contract !== contract ||
                    (requiresNetwork && !invocation.network) ||
                    (invocation.network?.fixed.length ?? 0) !== fixed.length ||
                    fixed.some((slot) => !invocation.network?.fixed.includes(slot)) ||
                    Object.keys(invocation.imports ?? {}).length !== expected.length ||
                    expected.some((slot) => {
                        const requirement = declared.get(slot);
                        const actual =
                            invocation.imports &&
                            Object.hasOwn(invocation.imports, slot) &&
                            invocation.imports[slot];
                        return (
                            !actual ||
                            (actual.fixed === undefined) !== sourced.has(slot) ||
                            (requirement !== undefined && actual.contractId !== requirement.contract) ||
                            !satisfiesModuleVersion(actual.version, requirement?.version)
                        );
                    })
                )
                    return yield* mismatch();
                const context = yield* Effect.try({
                    try: () => immutableDefinition(codec.decode(invocation.context)),
                    catch: mismatch,
                });
                const { receiptScope, receiptAccess } = invocation;
                let view: BoundOntology;
                const bindings = yield* receiveImports(
                    invocation.imports ?? {},
                    () => view,
                    invocation.follow,
                    invocation.network
                );
                view = yield* projectOntologyBackend(
                    {
                        backend,
                        guard: {
                            check: Effect.void,
                            receiptScope,
                            receiptAccess,
                            run: (work) =>
                                Effect.provideService(work, CurrentInvocation, {
                                    context,
                                    parentObject: immutableDefinition(invocation.parentObject),
                                    ...bindings,
                                    receiptScope,
                                    receiptAccess,
                                }),
                        },
                        context,
                        ir,
                        surface: ir.policy ? undefined : ir,
                    },
                    "owned"
                );
                return view;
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
