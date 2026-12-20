import { useOntology } from "@party-stack/ontology-react";
import { Link } from "@tanstack/react-router";
import { FileText, KeyRound, LockKeyhole } from "lucide-react";
import { defaultNotebookId } from "../ontology/folders";
import { query } from "../ontology/generated/query";
import { noteLocation } from "./navigation";
import type { NotesOntology } from "../ontology/generated/types";
import type { FragmentData } from "@party-stack/ontology/query";

export const searchResultFragment = query.fragment("Note", (note) => ({
    id: note.id,
    notebookId: note.notebookId,
    title: note.title,
    kind: note.kind,
}));

export function SearchResult({
    note,
    close,
}: {
    note: FragmentData<typeof searchResultFragment>;
    close: () => void;
}) {
    const ontology = useOntology<NotesOntology>();
    return (
        <Link
            {...noteLocation(
                note.notebookId === defaultNotebookId(ontology.context.userId)
                    ? "all"
                    : `folder:${note.notebookId}`,
                note.id
            )}
            onClick={close}
            onKeyDown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                const links = Array.from(event.currentTarget.closest("ul")!.querySelectorAll("a"));
                const index = links.indexOf(event.currentTarget);
                links[
                    Math.max(0, Math.min(links.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))
                ]?.focus();
            }}
        >
            {note.kind === "login" ? <KeyRound /> : note.kind === "secure" ? <LockKeyhole /> : <FileText />}
            <span>{note.title || "Untitled"}</span>
        </Link>
    );
}
