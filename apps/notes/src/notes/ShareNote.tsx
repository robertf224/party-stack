import { Share } from "lucide-react";
import { query } from "../ontology/generated/query";
import { IconButton, textError } from "./ui";
import { useWorkspace } from "./workspaceContext";
import type { ContextMenu } from "@base-ui/react/context-menu";
import type { Menu } from "@base-ui/react/menu";
import type { FragmentData } from "@party-stack/ontology/query";

export const noteShareFragment = query.fragment("Note", (note) => ({
    title: note.title,
    body: note.bodyMarkdown,
    kind: note.kind,
}));

async function shareNote(note: FragmentData<typeof noteShareFragment>) {
    if (note.kind !== "note") return;
    const text = note.body.replace(/!\[([^\]]*)\]\(attachment:[^)]+\)/g, "[Attachment: $1]");
    if (typeof navigator.share === "function") await navigator.share({ title: note.title, text });
    else await navigator.clipboard.writeText(text);
}

export function ShareNoteButton({ note }: { note: FragmentData<typeof noteShareFragment> }) {
    const { reportError } = useWorkspace();
    if (note.kind !== "note") return null;
    return (
        <IconButton
            label={typeof navigator.share === "function" ? "Share note" : "Copy note"}
            onClick={() =>
                void shareNote(note).catch((cause) => {
                    if (!(cause instanceof DOMException && cause.name === "AbortError"))
                        reportError(textError(cause));
                })
            }
        >
            <Share size={18} />
        </IconButton>
    );
}

export function ShareMenuItem({
    Parts,
    note,
}: {
    Parts: typeof Menu | typeof ContextMenu;
    note: FragmentData<typeof noteShareFragment>;
}) {
    const { reportError } = useWorkspace();
    return (
        <Parts.Item
            className="menu-item"
            onClick={() =>
                void shareNote(note).catch((cause) => {
                    if (!(cause instanceof DOMException && cause.name === "AbortError"))
                        reportError(textError(cause));
                })
            }
        >
            <Share />
            {typeof navigator !== "undefined" && typeof navigator.share === "function"
                ? "Share note…"
                : "Copy note"}
        </Parts.Item>
    );
}
