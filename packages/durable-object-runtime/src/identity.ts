import { BackendError } from "@party-stack/ontology-backend";
import { Table, type TablesService } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";

interface Installation {
    ontologyId: string;
    installedBy?: import("@party-stack/ontology-spec/utils").UserId;
    release?: string;
}
const identity = Table.make<Installation>({
    name: "party-stack:durable-object:ontology",
});

/** Records which ontology an object hosts, and refuses a different one: one ontology per object. */
export const claimDurableObjectOntology = (
    tables: TablesService,
    ontologyId: string,
    installation?: Pick<Installation, "installedBy" | "release">
) =>
    tables.transaction((tx) =>
        Effect.gen(function* () {
            const previous = yield* tx.get(identity, "identity", { forUpdate: true });
            if (previous && previous.ontologyId !== ontologyId)
                return yield* new BackendError({
                    operation: "ontology",
                    kind: "Conflict",
                    message:
                        "A Durable Object hosts one ontology; use a different object for another ontology.",
                    retryable: false,
                });
            // Cold starts of the same release do not need an interactive
            // request. An upgrade must authenticate the original installer.
            const user = installation?.installedBy;
            if (
                previous?.installedBy !== undefined &&
                user !== previous.installedBy &&
                (user !== undefined || previous.release !== installation?.release)
            )
                return yield* new BackendError({
                    operation: "ontology",
                    kind: "Forbidden",
                    message: "Only the installer can change this deployment.",
                    retryable: false,
                });
            const account = previous?.installedBy ?? user;
            const release = installation?.release;
            if (!previous || account !== previous.installedBy || release !== previous.release)
                yield* tx.put(identity, "identity", {
                    ontologyId,
                    ...(account !== undefined && { installedBy: account }),
                    ...(release !== undefined && { release }),
                });
            return account;
        })
    );
