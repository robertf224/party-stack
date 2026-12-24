import type { OntologyPullConfig as NativeConfig } from "@party-stack/ontology-backend/meta";
import type { ModuleRelease } from "@party-stack/ontology-spec";
import type { ReleaseGraph } from "@party-stack/ontology-storage/module";
import type { Runtimes, RuntimesLayer } from "@party-stack/runtime";
import type { Effect, Scope } from "effect";
export interface OntologyPullContext {
    readonly runtime: RuntimesLayer;
}
export type OntologyPullConfig = NativeConfig<Runtimes>;

/** Application-owned bindings. The release carries no credentials or destination. */
export interface OntologyTarget {
    readonly pull?: OntologyPullConfig;
    readonly deploy?: (
        release: ModuleRelease | ReleaseGraph
    ) => Effect.Effect<{ readonly id: string; readonly changed: boolean }, unknown, Runtimes | Scope.Scope>;
}
export interface OntologyConfig {
    readonly targets: Readonly<Record<string, OntologyTarget>>;
}
