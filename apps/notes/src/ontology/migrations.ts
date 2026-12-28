import { classifyBackendFailure } from "@party-stack/ontology-backend";
import { implementation } from "@party-stack/ontology-spec";
import { Table } from "@party-stack/ontology-storage/tables";
import { Effect } from "effect";
import { joinNoteMarkdown } from "./noteContent";
import { notesOntology } from "./ontology";
import type { OwnedStorageService } from "@party-stack/ontology-backend/owned";
import type { TablesService } from "@party-stack/ontology-storage/tables";

const migrations = Table.make<boolean>({ name: "notes:app-migrations" });
export const migrateNoteDocuments = Effect.fn("Notes.migrateDocuments")(
    function* (storage: OwnedStorageService, tables: TablesService) {
        // Table operations join the owned transaction, so the marker, documents
        // and their journal publication commit together.
        yield* storage.transaction((tx) =>
            Effect.gen(function* () {
                if (yield* tables.get(migrations, "whole-documents-v1")) return;
                for (const { key, value } of yield* tx.loadSubset("Note")) {
                    if (value.kind !== "note") continue;
                    const title = value.title as string;
                    const body = value.bodyMarkdown as string;
                    yield* tx.patch("Note", key, [
                        {
                            path: ["bodyMarkdown"],
                            value: joinNoteMarkdown(title === "Untitled" && !body ? "" : title, body),
                        },
                    ]);
                }
                yield* tables.put(migrations, "whole-documents-v1", true);
            })
        );
    },
    Effect.mapError((cause) => classifyBackendFailure("notes.migrate", cause))
);

// The unversioned stamp identifies the physical row format only. We don't
// serve old actions based on that stamp. Only the server binds handlers.
export const notesModule = implementation({
    revision: "preferences",
    ontology: notesOntology,
    migrations: [
        {
            id: "addPreferences",
            from: {
                revision: "before-preferences",
                ontology: {
                    ...notesOntology,
                    policy: undefined,
                    objectTypes: notesOntology.objectTypes.filter(({ name }) => name !== "Preferences"),
                    actionTypes: notesOntology.actionTypes.filter(({ name }) => name !== "setPanelWidths"),
                },
            },
        },
    ],
});
export const notesInstallation = {
    module: notesModule,
    adopt: ["before-preferences", "preferences"],
} as const;
