import { Folder } from "lucide-react";
import { query } from "../ontology/generated/query";
import { FolderMenu, folderMenuFragment } from "./FolderMenu";
import type { FragmentData } from "@party-stack/ontology/query";
import type { ReactElement, ReactNode } from "react";

export const folderLinkFragment = query.fragment("Notebook", (folder) => ({
    id: folder.id,
    name: folder.name,
    color: folder.color,
    menu: folderMenuFragment(folder),
}));

export function FolderLink({
    folder,
    nav,
    trailing,
}: {
    folder: FragmentData<typeof folderLinkFragment>;
    nav: (id: string, name: string, icon: ReactNode, trailing?: ReactNode) => ReactElement;
    trailing?: ReactNode;
}) {
    return (
        <FolderMenu
            folder={folder.menu}
            contextMenu
            trigger={nav(
                `folder:${folder.id}`,
                folder.name,
                <Folder style={{ color: folder.color }} />,
                trailing
            )}
        />
    );
}
