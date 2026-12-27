import { BackendError } from "@party-stack/ontology-backend";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";

const identity = Table.make<{ ontologyId: string; runAs?: string | number }>({
    name: "party-stack:durable-object:ontology",
});

/** Records which ontology an object hosts, and refuses a different one: one ontology per object. */
export const claimDurableObjectOntology = (
    tables: TablesService,
    ontologyId: string,
    runAs?: string | number
) =>
    tables.transaction((tx) =>
        Effect.gen(function* () {
            const previous = yield* tx.get(identity, "identity");
            if (previous && previous.ontologyId !== ontologyId)
                return yield* new BackendError({
                    operation: "ontology",
                    kind: "Conflict",
                    message:
                        "A Durable Object hosts one ontology; use a different object for another ontology.",
                    retryable: false,
                });
            if (previous?.runAs !== undefined && runAs !== undefined && previous.runAs !== runAs)
                return yield* new BackendError({
                    operation: "ontology",
                    kind: "Conflict",
                    message: "Transferring an execution owner requires an explicit move.",
                    retryable: false,
                });
            const account = previous?.runAs ?? runAs;
            if (!previous || account !== previous.runAs)
                yield* tx.put(identity, "identity", {
                    ontologyId,
                    ...(account !== undefined && { runAs: account }),
                });
            return account;
        })
    );
