import { useLiveQuery } from "@party-stack/ontology-react";
import { Check, Cloud, CloudOff, Plus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Documents } from "./documents";
import { documents, issues } from "./model";
import { Music } from "./music";
import type { Intent } from "./artifact";
import type { Desktop, Snapshot, RunningApp } from "./desktop";
import type { Controls } from "./library";

export interface AppProps {
    app: RunningApp;
    run: Controls["run"];
    online: boolean;
    intent?: Intent;
}

type Preview = (id: string) => ReactNode;

function Board({ app, preview, run }: Pick<AppProps, "app" | "run"> & { preview: Preview }) {
    const view = app.data;
    const list = useLiveQuery(view.liveQuery(issues));
    const files = useLiveQuery(view.liveQuery(documents));
    const [focus, select] = useState<string>();
    const [adding, add] = useState(false);
    if (list.status !== "ready" || files.status !== "ready")
        return (
            <div className="empty">
                {list.status === "error" || files.status === "error"
                    ? "Issues unavailable."
                    : "Loading issues…"}
            </div>
        );
    const rows = list.data.toSorted((a, b) => a.id.localeCompare(b.id));
    const selected = rows.find((r) => r.id === focus) ?? rows[0];
    return (
        <div className="split board">
            <div className="tasks">
                <div className="topline">
                    <h1>Field notes</h1>
                    <button className="secondary" onClick={() => add(!adding)}>
                        {adding ? (
                            "Cancel"
                        ) : (
                            <>
                                <Plus /> New issue
                            </>
                        )}
                    </button>
                </div>
                <p>
                    {rows.filter((item) => !item.done).length} open ·{" "}
                    {rows.filter((item) => item.done).length} completed
                </p>
                {adding && (
                    <form
                        className="new"
                        onSubmit={(event) => {
                            event.preventDefault();
                            const fields = new FormData(event.currentTarget);
                            const value = fields.get("title");
                            const documentId = fields.get("file");
                            const title = typeof value === "string" && value.trim();
                            if (!title || typeof documentId !== "string" || !documentId) return;
                            const id = "DB-" + crypto.randomUUID();
                            run(async () => {
                                await view.actions.newIssue.enqueue({
                                    id,
                                    title,
                                    documentId,
                                    label: "Task",
                                    done: false,
                                });
                                select(id);
                                add(false);
                            });
                        }}
                    >
                        <input
                            placeholder="Issue title"
                            aria-label="Issue title"
                            name="title"
                            required
                            maxLength={120}
                        />
                        <select name="file" aria-label="Linked document" required>
                            {files.data.map((file) => (
                                <option value={file.id} key={file.id}>
                                    {file.title}
                                </option>
                            ))}
                        </select>
                        <button className="primary">Add issue</button>
                    </form>
                )}
                <div className="task-list">
                    {rows.map((row) => (
                        <div key={row.id} className="task" data-current={row === selected}>
                            <button
                                className="tick"
                                aria-label={"Complete " + row.title}
                                aria-pressed={row.done}
                                onClick={() =>
                                    run(() => view.actions.setDone.enqueue({ id: row.id, done: !row.done }))
                                }
                            >
                                {row.done && <Check />}
                            </button>
                            <button
                                className="summary"
                                onClick={() => select(row.id)}
                                aria-pressed={row === selected}
                            >
                                <span>{row.title}</span>
                                <small>{row.label}</small>
                            </button>
                        </div>
                    ))}
                </div>
            </div>
            <aside className="linked">
                <h3>Linked document</h3>
                {selected && preview(selected.documentId)}
            </aside>
        </div>
    );
}

export type Downloads = Pick<Desktop, "download" | "remove"> & Pick<Snapshot, "audio">;

// These are trusted, built-in entry points. The shell fills just the slots
// requested by each app. An embedded preview doesn't pass a second replica.
export function Application({
    preview,
    downloads,
    ...props
}: AppProps & { preview: Preview; downloads: Downloads }) {
    const { app, online } = props;
    const edits = useLiveQuery(app.data.outbox.entries);
    const status = () => {
        if (edits.status === "error") return "Edit queue unavailable";
        if (edits.status !== "ready") return "Checking edits…";
        if (edits.data.some((row) => row.status === "blocked")) return "Sync blocked";
        if (edits.data.some((row) => row.prediction === "none")) return "Awaiting server";
        if (edits.data.length) return edits.data.length + " pending";
        if (!online) return "Offline";
        return app.manifest.main.kind === "player" ? "Online" : "No pending edits";
    };
    return (
        <div className={"workspace " + app.manifest.accent}>
            {app.manifest.main.kind === "board" ? (
                <Board app={app} run={props.run} preview={preview} />
            ) : app.manifest.main.kind === "library" ? (
                <Documents {...props} />
            ) : (
                <Music {...props} downloads={downloads} />
            )}
            <div className="status">
                <span>
                    {online ? <Cloud /> : <CloudOff />}
                    {status()}
                </span>
                <span>v{app.manifest.version}</span>
            </div>
        </div>
    );
}
