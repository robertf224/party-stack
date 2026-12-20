import { useOntology } from "@party-stack/ontology-react";
import { defaultNotebookId } from "../ontology/folders";
import { MissingFolder } from "./MissingFolder";
import { NoteList, type NotesListProps } from "./NoteList";
import type { NotesOntology } from "../ontology/generated/types";

export function NotesListQuery({
    folders,
    ...props
}: NotesListProps & { folders: readonly { id: string }[] }) {
    const { context } = useOntology<NotesOntology>();
    if (props.view === "trash") return <NoteList {...props} />;
    const id = props.view.startsWith("folder:") ? props.view.slice(7) : defaultNotebookId(context.userId);
    return folders.some((folder) => folder.id === id) ? (
        <NoteList {...props} notebookId={id} />
    ) : (
        <MissingFolder {...props} />
    );
}
