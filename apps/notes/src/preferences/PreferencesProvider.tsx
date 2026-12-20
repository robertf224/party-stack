import { useOntology, useLiveSuspenseQuery } from "@party-stack/ontology-react";
import { eq, type QueryResult } from "@party-stack/ontology/query";
import { useCallback, useMemo, type ReactNode } from "react";
import { query } from "../ontology/generated/query";
import { PreferencesContext, type PanelWidths } from "./context";
import type { NotesOntology } from "../ontology/generated/types";

export function preferencesQuery(userId: string) {
    return query
        .from({ preferences: "Preferences" })
        .where(({ preferences }) => eq(preferences.id, userId))
        .select(({ preferences }) => ({
            foldersWidth: preferences.foldersWidth,
            notesWidth: preferences.notesWidth,
        }))
        .first();
}
type PreferencesData = QueryResult<ReturnType<typeof preferencesQuery>>;
export function PreferencesProvider({ children }: { children: ReactNode }) {
    const ontology = useOntology<NotesOntology>();
    const { data } = useLiveSuspenseQuery(preferencesQuery(ontology.context.userId));
    return <PreferencesValue data={data}>{children}</PreferencesValue>;
}
function PreferencesValue({ children, data }: { children: ReactNode; data: PreferencesData | undefined }) {
    const ontology = useOntology<NotesOntology>();
    const setWidths = useCallback(
        (widths: PanelWidths) =>
            ontology.actions.setPanelWidths({
                preferences: ontology.context.userId,
                foldersWidth: Math.round(widths.folders),
                notesWidth: Math.round(widths.notes),
            }),
        [ontology]
    );
    const value = useMemo(
        () => ({ widths: { folders: data?.foldersWidth ?? 240, notes: data?.notesWidth ?? 300 }, setWidths }),
        [data?.foldersWidth, data?.notesWidth, setWidths]
    );
    if (!data) throw new Error("Device preferences are missing.");
    return <PreferencesContext value={value}>{children}</PreferencesContext>;
}
