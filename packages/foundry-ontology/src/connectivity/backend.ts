import {
    BackendError,
    makeOntologyBackend,
    objectExecutor,
    objectRead,
    readLimitExceeded,
    resolveReadLimits,
    type ActionBinding,
    type ReadLimits,
} from "@party-stack/ontology-backend";
import { compileObjectSubset, objectSubset } from "@party-stack/ontology-backend/subset";
import { candidateKeys } from "@party-stack/ontology-storage";
import { Effect, Semaphore } from "effect";
import { transport, type FoundryConnection } from "../transport.js";
import { service } from "../utils/service.js";
import { foundryConnectivityOntology as ir, type FoundrySource } from "./ontology.js";
import { applySetting, failure, rejected, settingChange, settings } from "./settings.js";
import { readSources, sourceRid } from "./sources.js";

export interface FoundryConnectivityOptions extends FoundryConnection, Partial<ReadLimits> {
    /** Exactly the HTTPS sources this installation can inspect and manage.
     * Foundry also authorizes each request as the connected account. */
    readonly sources: readonly FoundrySource[];
}

function scope({ baseUrl, sources }: FoundryConnectivityOptions) {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password) throw new TypeError();
    const directory = new Map<string, FoundrySource>();
    for (const { rid, origin } of sources) {
        const target = new URL(origin);
        if (
            !sourceRid.safeParse(rid).success ||
            directory.has(rid) ||
            target.protocol !== "https:" ||
            target.origin !== origin
        )
            throw new TypeError();
        directory.set(rid, { rid, origin });
    }
    return { directory, base: url.origin };
}

export const makeFoundryConnectivityBackend = Effect.fn("Foundry.connectivity.open")(function* (
    options: FoundryConnectivityOptions
) {
    const { directory, base } = yield* Effect.try({
        try: () => scope(options),
        catch: () =>
            rejected(
                "Expected an HTTPS Foundry instance and distinct, origin-pinned Data Connection RIDs.",
                "InvalidConfiguration"
            ),
    });
    const limits = resolveReadLimits(options);
    if (limits instanceof BackendError) return yield* limits;
    const { fetch } = yield* transport({ baseUrl: base, egress: options.egress });
    const open = (signal: AbortSignal) => service(base, fetch, signal);
    const gates = new Map(Array.from(directory.keys(), (rid) => [rid, Semaphore.makeUnsafe(1)]));
    function action(name: string): ActionBinding | undefined {
        if (!settings.has(name)) return;
        return {
            supportsIdempotency: false,
            apply: Effect.fn("Foundry.connectivity.change")(function* ({
                id,
                parameters,
                attachmentUploads,
            }) {
                if (attachmentUploads?.length) return yield* rejected("Settings do not accept attachments.");
                const parsed = settingChange.safeParse({ name, parameters });
                if (!parsed.success) return yield* rejected("Invalid Foundry source change.");
                const source = directory.get(parsed.data.parameters.source);
                if (!source) return yield* rejected("Unknown source.", "NotFound");
                // Serialize in this installation. The service does not offer a
                // cross-client lock or a conditional source update.
                yield* gates.get(source.rid)!.withPermits(1)(
                    Effect.tryPromise({
                        try: (signal) => applySetting(open(signal), source, parsed.data),
                        catch: (cause) => (cause instanceof BackendError ? cause : failure(cause, "write")),
                    })
                );
                return {
                    operationId: id,
                    outcome: "committed" as const,
                    affected: [{ objectType: "Source", keys: [source.rid] }],
                };
            }),
        };
    }
    return makeOntologyBackend({
        ir,
        name: "foundry-connectivity",
        sourceId: JSON.stringify([
            "foundry-connectivity",
            base,
            Array.from(directory.keys())
                .sort()
                .map((rid) => directory.get(rid)),
        ]),
        readLimits: limits,
        action,
        executeFunction: () => Effect.fail(rejected("Connectivity exposes no functions.", "NotImplemented")),
        refresh: () => ({ pollIntervalMs: 60_000 }),
        supports: (document) => ({
            execute: objectRead(document) ? "exact" : "unsupported",
            watch: "unsupported",
        }),
        execute: objectExecutor((request, _columns, allowance) =>
            Effect.gen(function* () {
                const { objectType, query = {} } = yield* compileObjectSubset(ir, request);
                if (objectType !== "Source") return yield* rejected("Unknown source object type.");
                if (query.limit === 0) return { rows: [], complete: true, fetchedRows: 0 };
                const keys = candidateKeys(query.where, "rid", Infinity);
                const selected = keys
                    ? keys.flatMap((key) => {
                          const source = typeof key === "string" && directory.get(key);
                          return source ? [source] : [];
                      })
                    : Array.from(directory.values());
                if (allowance && selected.length > allowance.maxRows)
                    return yield* readLimitExceeded({
                        operation: "foundry.connectivity.read",
                        subject: "This read of Foundry sources",
                        budget: allowance.maxRows,
                        limits: allowance.limits,
                        reason: "Filter by source RID or narrow the directory.",
                    });
                const rows = yield* Effect.tryPromise({
                    try: (signal) => readSources(open(signal), selected),
                    catch: (cause) => failure(cause, "query"),
                });
                return {
                    rows: rows.map((value) => ({ key: value.rid, value })),
                    complete: true,
                    fetchedRows: rows.length,
                    fulfilledSubset: objectSubset("Source", keys ? { where: query.where } : {}),
                };
            })
        ),
    });
});
