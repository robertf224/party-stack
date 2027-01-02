import { createOntologyReplica } from "@party-stack/ontology";
import { queryBuilder } from "@party-stack/ontology/query";
import { workerClient } from "@party-stack/ontology/worker";
import { Effect } from "effect";
import { webPlatform } from "../src/index.js";
import type { OntologyDefinition } from "@party-stack/ontology";

const scope = new URL(location.href).searchParams.get("scope")!;
const ontology = await createOntologyReplica({
    client: workerClient(() => {
        const url = new URL("./public-owner.worker.ts", import.meta.url);
        url.searchParams.set("scope", scope);
        return new SharedWorker(url, { name: scope, type: "module" });
    }),
    platform: webPlatform({ storage: "memory" }),
    writes: { defaultVisibility: "optimistic" },
});
let outcome: "idle" | "pending" | "confirmed" | { error: string } = "idle";
Reflect.set(window, "publicSetup", {
    rows: async () =>
        (
            await ontology.query(queryBuilder<OntologyDefinition>().from({ counter: "Counter" }), {
                readFrom: "replica",
            })
        ).map((row) => ({
            id: row.id,
            count: row.count,
        })),
    increment: () => {
        outcome = "pending";
        void ontology.actions.increment!({}).then(
            () => {
                outcome = "confirmed";
            },
            (error: unknown) => {
                outcome = { error: String(error) };
            }
        );
    },
    outcome: () => outcome,
    diagnostics: async () => ({
        status: await Effect.runPromise(ontology.replica.status.get),
        outbox: await Effect.runPromise(ontology.replica.outbox.entries),
    }),
    cleanup: () => ontology.cleanup(),
});
