import { useOntology, useLiveSuspenseQuery } from "@party-stack/ontology-react";
import { Folder } from "lucide-react";
import { Suspense, type ReactElement, type ReactNode } from "react";
import { defaultNotebookId } from "../ontology/folders";
import { downloadFolder } from "./downloadFolder";
import { DownloadStatus } from "./DownloadStatus";
import { FolderLink, folderLinkFragment } from "./FolderLink";
import type { NotesOntology } from "../ontology/generated/types";
import type { FragmentData } from "@party-stack/ontology/query";

type FolderRow = {
    id: string;
    link: FragmentData<typeof folderLinkFragment>;
    pinId?: string;
    ready?: boolean;
    error?: unknown;
};
type Props = {
    nav: (id: string, name: string, icon: ReactNode, trailing?: ReactNode) => ReactElement;
    folders: readonly FolderRow[];
};

function FolderRows({ nav, folders }: Props) {
    const ontology = useOntology<NotesOntology>();
    const defaultId = defaultNotebookId(ontology.context.userId);
    const indicator = (folder?: FolderRow) =>
        folder?.pinId && folder.ready && !folder.error ? <DownloadStatus compact status="ready" /> : null;
    return (
        <>
            {nav(
                "all",
                "Notes",
                <Folder style={{ color: "var(--accent)" }} />,
                indicator(folders.find((folder) => folder.id === defaultId))
            )}
            {folders
                .filter((folder) => folder.id !== defaultId)
                .map((folder) => (
                    <FolderLink key={folder.id} folder={folder.link} nav={nav} trailing={indicator(folder)} />
                ))}
        </>
    );
}

function DownloadedFolders({ nav, folders }: Props) {
    const { data: entries } = useLiveSuspenseQuery(useOntology().pins(downloadFolder).entries);
    const pins = new Map(entries.map((entry) => [entry.inputs.folderId, entry]));
    return (
        <FolderRows
            nav={nav}
            folders={folders.map((folder) => {
                const pin = pins.get(folder.id);
                return { ...folder, pinId: pin?.id, ready: pin?.ready, error: pin?.error };
            })}
        />
    );
}

export function Folders(props: Props) {
    // The folders are already loaded by the layout. Acquiring the status view
    // must not hide navigation while its first snapshot is arriving.
    return (
        <Suspense fallback={<FolderRows {...props} />}>
            <DownloadedFolders {...props} />
        </Suspense>
    );
}
