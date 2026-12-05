import { queryBuilder } from "@party-stack/ontology/query";
import { useEffect, useState } from "react";
import type { IssueTrackerOntology } from "../ontology/generated/types";
import type { LiveOntology } from "@party-stack/ontology";

const q = queryBuilder<IssueTrackerOntology>();
/** One-shot aggregate queries: counts by status, overall totals, and completions per UTC week. */
const statsQuery = (projectId: string | undefined) => {
    const issues = projectId
        ? q.from("Issue").where((issue) => q.eq(issue.projectId, projectId))
        : q.from("Issue");
    return q.document({
        byStatus: issues
            .groupBy((issue) => ({ status: issue.issueStatus }))
            .orderBy(() => q.count(), "desc")
            .select((group) => ({ status: group.status, count: q.count() })),
        totals: issues.aggregate((issue) => ({
            count: q.count(),
            completed: q.count({ where: q.eq(issue.issueStatus, "Completed") }),
            projects: q.count(issue.projectId, { distinct: true }),
        })),
        weeks: issues
            // A missing value is not null: completed issues are those with a completion time.
            .where((issue) => q.ne(issue.issueCompletedAt, undefined))
            .groupBy((issue) => ({ week: q.timeBucket(issue.issueCompletedAt, { unit: "week" }) }))
            .orderBy((group) => group.week, "desc")
            .limit(4)
            .select((group) => ({ week: group.week, completed: q.count() })),
    });
};
type Stats = ReturnType<typeof statsQuery>["~result"];

/** Aggregates computed by the source, not from synced rows: refreshes when `version` changes. */
export function IssueStats({
    ontology,
    projectId,
    version,
}: {
    ontology: Pick<LiveOntology, "query">;
    projectId?: string;
    version: unknown;
}) {
    const [stats, setStats] = useState<Stats>();
    const [error, setError] = useState<string>();
    const [refreshes, setRefreshes] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        ontology.query(statsQuery(projectId), { signal: controller.signal }).then(
            (value) => {
                setStats(value);
                setError(undefined);
            },
            (cause: unknown) => {
                if (!controller.signal.aborted)
                    setError(cause instanceof Error ? cause.message : "Could not load stats.");
            }
        );
        return () => controller.abort();
    }, [ontology, projectId, version, refreshes]);
    return (
        <section
            aria-label="Issue stats"
            className="mx-2 mt-3 rounded-md border border-slate-200/70 px-2 py-2 text-[12px]"
        >
            <div className="mb-1 flex items-center justify-between font-medium text-slate-700">
                <span>Issue stats</span>
                <button
                    type="button"
                    aria-label="Refresh issue stats"
                    className="rounded px-1 text-slate-500 hover:bg-slate-200/60"
                    onClick={() => setRefreshes((n) => n + 1)}
                >
                    ↻
                </button>
            </div>
            {error ? (
                <p role="alert" className="text-red-600">
                    {error}
                </p>
            ) : !stats ? (
                <p className="text-slate-500">Loading…</p>
            ) : (
                <>
                    <p className="text-slate-600" data-testid="issue-stats-totals">
                        {stats.totals.count} issues · {stats.totals.completed} completed ·{" "}
                        {stats.totals.projects} projects
                    </p>
                    <ul className="mt-1 space-y-0.5" data-testid="issue-stats-status">
                        {stats.byStatus.map((row) => (
                            <li key={row.status ?? ""} className="flex justify-between text-slate-600">
                                <span>{row.status ?? "No status"}</span>
                                <span className="tabular-nums">{row.count}</span>
                            </li>
                        ))}
                    </ul>
                    {stats.weeks.length ? (
                        <ul className="mt-1 space-y-0.5 text-slate-500" data-testid="issue-stats-weeks">
                            {stats.weeks.map((row) => (
                                <li key={row.week?.toString() ?? ""} className="flex justify-between">
                                    <span>Week of {row.week?.toString().slice(0, 10) ?? "unknown"}</span>
                                    <span className="tabular-nums">{row.completed}</span>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </>
            )}
        </section>
    );
}
