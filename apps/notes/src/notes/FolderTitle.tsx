import { Folder } from "lucide-react";
import { query } from "../ontology/generated/query";
import type { FragmentData } from "@party-stack/ontology/query";

export const folderTitleFragment = query.fragment("Notebook", (folder) => ({
    name: folder.name,
    color: folder.color,
}));

export function FolderTitle({ folder }: { folder: FragmentData<typeof folderTitleFragment> }) {
    return (
        <>
            <Folder className="view-icon" style={{ color: folder.color }} />
            <span>{folder.name}</span>
        </>
    );
}
