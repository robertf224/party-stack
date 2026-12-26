import { createOntologyReplica } from "@party-stack/ontology";
import { eq } from "@party-stack/ontology/query";
import { notesOptions } from "../src/notes/options";
import { query } from "../src/ontology/generated/query";
import type { NotesOntology } from "../src/ontology/generated/types";

/** A clean, isolated tab view. Only the worker cache is shared with the UI. */
export async function openTrashBenchmark() {
    const tab = await createOntologyReplica<NotesOntology>(notesOptions);
    const trash = query.from({ note: "Note" }).where(({ note }) => eq(note.trashed, true));
    try {
        return {
            initialTrashRows: (await tab.query(trash, { readFrom: "local" })).length,
            load: () => tab.query(trash, { readFrom: "replica", waitFor: "complete" }),
            close: () => tab.cleanup(),
        };
    } catch (error) {
        await tab.cleanup();
        throw error;
    }
}
