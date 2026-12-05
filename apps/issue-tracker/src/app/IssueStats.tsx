import { o } from "@party-stack/ontology";
import * as q from "@party-stack/ontology/query";
import { useEffect, useState } from "react";
import type { LiveOntology } from "@party-stack/ontology";
import type { QueryDocument } from "@party-stack/ontology-spec";

interface Stats {
    readonly byStatus: readonly { readonly status?: string; readonly count: number }[];
    readonly totals: { readonly count: number; readonly completed: number; readonly projects: number };
    readonly weeks: readonly { readonly week?: { toString(): string }; readonly completed: number }[];
}
/** One-shot aggregate queries: counts by status, overall totals, and completions per UTC week. */
const statsQuery = (projectId: string | undefined): QueryDocument => {
    const scope = projectId ? q.eq(q.field("i", "projectId"), q.input("projectId")) : undefined;
    const from = { source: { objectType: "Issue" }, binding: "i" };
    const completed = q.ne(q.field("i", "issueCompletedAt"), q.literal(undefined));
    return {
        inputs: projectId ? [{ name: "projectId", displayName: "projectId", type: o.string({}) }] : [],
        select: [
            q.sub("byStatus", {
                from,
                ...(scope ? { where: scope } : {}),
                groupBy: {
                    binding: "g",
                    keys: [{ name: "status", expression: q.field("i", "issueStatus") }],
                },
                orderBy: [{ expression: q.count(), direction: "desc" }],
                select: [q.selectField("status", q.field("g", "status")), q.selectField("count", q.count())],
            }),
            q.sub(
                "totals",
                {
                    from,
                    ...(scope ? { where: scope } : {}),
                    groupBy: { binding: "g", keys: [] },
                    select: [
                        q.selectField("count", q.count()),
                        q.selectField(
                            "completed",
                            q.count(undefined, {
                                where: q.eq(q.field("i", "issueStatus"), q.literal("Completed")),
                            })
                        ),
                        q.selectField("projects", q.count(q.field("i", "projectId"), { distinct: true })),
                    ],
                },
                "one"
            ),
            q.sub("weeks", {
                from,
                // A missing value is not null: completed issues are those with a completion time.
                where: scope ? q.and(scope, completed) : completed,
                groupBy: {
                    binding: "g",
                    keys: [
                        {
                            name: "week",
                            expression: q.timeBucket(q.field("i", "issueCompletedAt"), { unit: "week" }),
                        },
                    ],
                },
                orderBy: [{ expression: q.field("g", "week"), direction: "desc" }],
                page: { limit: 4 },
                select: [q.selectField("week", q.field("g", "week")), q.selectField("completed", q.count())],
            }),
        ],
    };
};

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
        ontology
            .query(statsQuery(projectId), {
                inputs: projectId ? { projectId } : {},
                signal: controller.signal,
            })
            .then(
                (value) => {
                    setStats(value as unknown as Stats);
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
