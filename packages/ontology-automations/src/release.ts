import { BackendError } from "@party-stack/ontology-backend";
import {
    analyzeAutomationCatalog,
    type ReleaseManifest,
    type StoredAutomation,
} from "@party-stack/ontology-spec";
import { Effect, Exit, Scope } from "effect";
import { fingerprint } from "./identity.js";
import { automationQuery, checkSource, prepareRule, trigger, invalid } from "./rule.js";
import { runStoredAutomations, type AutomationCatalogHandle } from "./stored.js";
import type { AutomationSource } from "./delivery.js";
import type { AutomationHandle } from "./types.js";
type Handle = AutomationHandle | AutomationCatalogHandle;
/** Activate one release in its runtime scope. An owned writer schedules work
 * in the same transaction. A remote source supplies a periodic safety read.
 * Only one host should observe an installation. */
export const runAutomations = Effect.fn("Automation.activate")(function* (
    manifest: ReleaseManifest,
    source: AutomationSource
) {
    const plans = yield* Effect.try({
        try: () => {
            const ir = manifest.ontology;
            const entries = Object.entries(manifest.automations ?? {});
            if (entries.length) checkSource(ir, source);
            return entries.map(([name, rule]) => {
                // A new release alone (e.g. an index change) leaves membership intact.
                const id = fingerprint([
                    source.identity,
                    ir.id,
                    name,
                    rule.kind === "catalog" ? rule : trigger(rule),
                ]);
                const key = "module:" + id;
                if (rule.kind === "catalog") {
                    const root = analyzeAutomationCatalog(ir, rule);
                    const query = automationQuery<StoredAutomation>(ir, source, rule.query, root.name, false);
                    return [name, runStoredAutomations({ name: key, ontology: ir, query }, source)] as const;
                }
                return [name, prepareRule(ir, source, key, rule)] as const;
            });
        },
        catch: (cause) => (cause instanceof BackendError ? cause : invalid("Invalid automation definition.")),
    });
    const scope = yield* Scope.fork(yield* Effect.scope);
    const handles = new Map<string, Handle>();
    yield* Effect.gen(function* () {
        for (const [name, plan] of plans) handles.set(name, yield* plan);
    }).pipe(
        Scope.provide(scope),
        Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(scope, exit) : Effect.void))
    );
    return handles as ReadonlyMap<string, Handle>;
});
