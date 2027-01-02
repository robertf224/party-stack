import { useLiveSuspenseQuery } from "@party-stack/ontology-react";
import { eq, ilike, or } from "@party-stack/ontology/query";
import { query } from "../ontology/generated/query";
import { SearchResult, searchResultFragment } from "./SearchResult";
import { GlassButton } from "./ui";
import { useWindowSize } from "./useWindowSize";

function searchResults(search: string, limit: number) {
    let notes = query.from({ row: "Note" }).where(({ row }) => eq(row.trashed, false));
    const term = search.trim();
    if (term)
        notes = notes.where(({ row }) =>
            or(ilike(row.title, `%${term}%`), ilike(row.bodyMarkdown, `%${term}%`))
        );
    return notes
        .orderBy(({ row }) => row.updatedAt, "desc")
        .orderBy(({ row }) => row.id)
        .limit(limit)
        .select(({ row }) => ({ id: row.id, result: searchResultFragment(row) }));
}

export function Results({ search, close }: { search: string; close: () => void }) {
    const { limit, pending, grow } = useWindowSize(search, 30);
    const { data } = useLiveSuspenseQuery(searchResults(search, limit + 1));
    return data.length ? (
        <>
            <ul aria-label="Search results">
                {data.slice(0, limit).map((note) => (
                    <li key={note.id}>
                        <SearchResult note={note.result} close={close} />
                    </li>
                ))}
            </ul>
            {data.length > limit && (
                <GlassButton disabled={pending} onClick={grow}>
                    {pending ? "Loading…" : "Load more"}
                </GlassButton>
            )}
        </>
    ) : (
        <p className="search-empty">No matching notes</p>
    );
}
