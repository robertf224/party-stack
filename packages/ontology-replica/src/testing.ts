import { queryHandler } from "@party-stack/ontology-backend";
import { makeMetadataBackend } from "@party-stack/ontology-backend/meta";
import { Effect, PubSub, Stream } from "effect";
import type { OntologyBackendService } from "@party-stack/ontology-backend";
// Private fault-injection seam. Not exported from the package.
export * from "./engine.js";
import { makeReplicaKernel, type ReplicaOptions as KernelOptions } from "./engine.js";
import { replicaController } from "./internal.js";
import { bindSession, sessionControls, sessionDelivery, type BoundParent } from "./parent.js";
import type { ReplicaService as Kernel } from "./engine.js";
/** Direct hooks for tests which deliberately pause, replace or corrupt a client stream. */
export const sessionFixture = (replica: import("./service.js").ReplicaService) =>
    replicaStateSource(replicaController(replica));

export type TestParent = BoundParent & {
    readonly openDelivery?: Kernel["subscribeClient"];
    readonly acknowledgeDelivery?: Kernel["acknowledgeDelivery"];
};
export const replicaStateSource = (kernel: Kernel): TestParent => ({
    ...sessionControls(kernel),
    sourceId: kernel.sourceId,
    supportsIdempotency: true,
    openDelivery: sessionDelivery(kernel),
    acknowledgeDelivery: kernel.acknowledgeDelivery,
});

export const testSessions = (source: TestParent) => ({
    sourceId: source.sourceId,
    ...bindSession(source, source.openDelivery, source.acknowledgeDelivery ?? (() => Effect.void)),
});

// Some fault fixtures deliberately implement only a parent session. Any
// accidental ordinary provider read or duplicate submission must fail the test.
export type ReplicaOptions = KernelOptions | (Omit<KernelOptions, "backend"> & { source: TestParent });
export const makeReplica = (options: ReplicaOptions) => {
    if ("backend" in options) return makeReplicaKernel(options);
    const { source, ...settings } = options;
    const unexpected = () => Effect.die("Unexpected provider call on a private session");
    return makeReplicaKernel({
        ...settings,
        backend: {
            name: "session fixture",
            supportsIdempotency: false,
            ...testSessions(source),
            executeFunction: unexpected,
            applyAction: unexpected,
            query: unexpected,
        },
    });
};
export { makeCachedProxy } from "./proxy.js";
import { connectReplicaDelivery as connect } from "./parent.js";
export const connectReplicaDelivery = (
    child: Kernel,
    source: TestParent,
    options?: Parameters<typeof connect>[2]
) => connect(child, testSessions(source), options);

/** Metadata serving an editable definition, for tests of dynamic definitions. Watches report
 * each edit. */
export const editableMetadata = (initial: import("@party-stack/ontology-spec").OntologyIR) =>
    Effect.gen(function* () {
        let current = initial;
        const edits = yield* PubSub.unbounded<void>();
        const backend: OntologyBackendService = {
            ...makeMetadataBackend(initial),
            query: queryHandler(
                (document, settings) =>
                    Effect.suspend(() => makeMetadataBackend(current).query(document, settings)),
                (subset) => Effect.suspend(() => makeMetadataBackend(current).query(subset))
            ),

            watch: () =>
                Effect.map(PubSub.subscribe(edits), (subscription) =>
                    Stream.as(Stream.fromSubscription(subscription), "reset" as const)
                ),
        };
        return {
            backend,
            edit: (next: import("@party-stack/ontology-spec").OntologyIR) =>
                Effect.suspend(() => {
                    current = next;
                    return PubSub.publish(edits, undefined);
                }),
        };
    });
