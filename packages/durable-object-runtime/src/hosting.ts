import { BackendError } from "@party-stack/ontology-backend";
import { deploy, type FunctionResolvers } from "@party-stack/ontology-backend/owned";
import {
    activateSubscriptions,
    openWorkflows,
    checkExecutionIdentity,
    type ResolvePrincipal,
    CurrentInvocation,
    projectOntologyBackend,
} from "@party-stack/ontology-host/projection";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import {
    immutableDefinition,
    declaredEgress,
    fixedEgress,
    type ModuleRelease,
    type ParentObject,
} from "@party-stack/ontology-spec";
import { referenceTargets, egressTargets, userId } from "@party-stack/ontology-spec/utils";
import { exclusiveOwnerLiveness } from "@party-stack/ontology-storage/blobs";
import { contractId, satisfiesModuleVersion } from "@party-stack/ontology-storage/module";
import { Table } from "@party-stack/ontology-storage/tables";
import { preparePrograms } from "@party-stack/ontology-subscriptions/hosting";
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
import type { EgressBindings, RemoteEgress } from "./hostingEgress.js";
import type { BackendAdapter, BoundOntology } from "@party-stack/ontology-host";

/** Only the hosting Worker can call the object. Never reconstruct this envelope
 * from caller headers. The request body remains a streaming ontology RPC. */
type Invocation<I, F = Follow, N = EgressBindings> = {
    readonly objectId: string;
    readonly parentObject: ParentObject | null;
    readonly release: string;
    readonly contract: string;
    readonly context: string;
    readonly user?: string | number;
    readonly receiptScope: string;
    readonly receiptAccess: string;
    readonly imports?: I;
    readonly follow?: F;
    readonly egress?: N;
};
export type ObjectInvocation = Invocation<RemoteImports, Rpc.Stub<Follow>, RemoteEgress>;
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
            user: handler.user,
            receiptScope: handler.receiptScope,
            receiptAccess: handler.receiptAccess,
            release: version,
            contract: yield* Effect.try({ try: () => contractId(ontology), catch: mismatch }),
            context: codec.encode(context),
            ...(yield* serveImports(egressTargets(ontology).size > 0)),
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
    /** Account authenticated at deployment. Cold starts may reuse the stored installer. */
    readonly installedBy?: import("@party-stack/ontology-spec/utils").UserId;
    readonly resolvePrincipal?: ResolvePrincipal;
}

/** One installed authority per object. Activate the trusted release on a cold
 * start, even when the first event is an alarm. Only the execution account id survives between activations. */
export const makeDurableObjectEndpoint = Effect.fn("DurableObject.endpoint")(function* (
    options: DurableObjectEndpointOptions
) {
    const { release, objectId } = options;
    const ir = release.manifest.ontology;
    if (!ir.id || !objectId) return yield* mismatch();
    const contract = yield* Effect.try({ try: () => contractId(ir), catch: mismatch });
    const sourced = referenceTargets(ir);
    const declared = new Map(Object.entries(release.manifest.imports ?? {}));
    const fixed = [...fixedEgress(declaredEgress(release.manifest.implementation.functions))];
    const requiresEgress = fixed.length > 0 || egressTargets(ir).size > 0;
    const expected = [...new Set([...sourced, ...declared.keys()])];
    const runtime = yield* makeDurableObjectRuntime({
        ...options,
        owner: objectId,
        namespace: ir.id,
    });
    const user = options.installedBy;
    const installedBy = yield* claimDurableObjectOntology(runtime.tables, ir.id, {
        installedBy:
            user === undefined ? undefined : yield* Effect.try({ try: () => userId(user), catch: mismatch }),
        release: release.id,
    });
    yield* checkExecutionIdentity(release.manifest, installedBy, options.resolvePrincipal);
    const programs = yield* Effect.try({ try: () => preparePrograms(release), catch: mismatch });
    const installed = yield* deploy(release, {
        mutators: programs.mutators,
        ...options.functions,
        ownerLiveness: exclusiveOwnerLiveness(options.storage),
    }).pipe(Effect.provideService(Runtime, runtime));
    const backend = yield* installed.open;
    const scheduled = yield* activateSubscriptions(release.manifest, backend, programs, {
        installedBy,
        resolvePrincipal: options.resolvePrincipal,
        deployment: ir.id,
        node: ir.id,
        instance: objectId,
    }).pipe(Effect.provideService(Runtime, runtime));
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
                    (requiresEgress && !invocation.egress) ||
                    (invocation.egress?.fixed.length ?? 0) !== fixed.length ||
                    fixed.some((slot) => !invocation.egress?.fixed.includes(slot)) ||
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
                    invocation.egress
                );
                view = yield* projectOntologyBackend(
                    {
                        backend,
                        guard: {
                            user: invocation.user,
                            check: Effect.void,
                            receiptScope,
                            receiptAccess,
                            run: (work) =>
                                Effect.provideService(work, CurrentInvocation, {
                                    context,
                                    user: invocation.user,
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
    const dashboard = scheduled?.dashboard;
    const handle = yield* makeOntologyHttpHandler(server);
    yield* runtime.scheduler.start;
    return {
        // This is a trusted local binding. Expose it with an ordinary ontology
        // server only after authenticating the account in the outer Worker.
        workflows: dashboard ? (account: string | number) => openWorkflows(dashboard, account) : undefined,
        ontology: (request: Request, invocation: ObjectInvocation) =>
            handle(request, Context.make(caller, invocation)),
        alarm: runtime.scheduler.wake,
    };
});
