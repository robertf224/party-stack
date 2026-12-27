import { useLiveQuery } from "@party-stack/ontology-react";
import { ArrowUpRight, BookOpen, Pencil, Copy, FileText, MessagesSquare, Send, Plus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { documents, documentById, messages, type Document, type discussion } from "./model";
import { plainText, renderView, type Catalog, type ViewTree } from "./surface";
import type { AppProps } from "./apps";
import type { Intent } from "./artifact";
import type { RunningApp } from "./desktop";
import type { OntologyReplica } from "@party-stack/ontology";

const web: Catalog<ReactNode> = {
    divider: (id) => <hr key={id} />,
    stack: (id, children) => (
        <div className="article" key={id}>
            {children}
        </div>
    ),
    text: (id, value, style) => (style === "heading" ? <h2 key={id}>{value}</h2> : <p key={id}>{value}</p>),
};

function Article({ provider, id, view }: { provider: RunningApp; id: string; view: ViewTree }) {
    const result = useLiveQuery(provider.data.liveQuery(documentById, { inputs: { id } }));
    const row = result.status === "ready" && result.data[0];
    if (!row) return <p>No preview available.</p>;
    return renderView(view, row, web);
}

export function Preview({
    intent,
    provider,
    open,
}: {
    intent: Intent;
    provider?: RunningApp;
    open: (target: Intent) => void;
}) {
    const view = provider?.manifest.views.preview;
    return (
        <div className="preview">
            <FileText />
            {provider && view ? (
                <Article provider={provider} view={view} id={intent.id} />
            ) : (
                <p>Install Documents to preview this file.</p>
            )}
            <button className="link" onClick={() => open(intent)}>
                {provider ? "Open in Documents" : "Browse apps"}
                <ArrowUpRight />
            </button>
        </div>
    );
}

type Discussion = OntologyReplica<typeof discussion.Type>;
function Messages({ view, run }: { view: Discussion; run: AppProps["run"] }) {
    const result = useLiveQuery(view.liveQuery(messages));
    const [text, write] = useState("");
    const [sending, send] = useState(false);
    return (
        <div className="comments">
            {result.status === "ready" && result.data.length === 0 && <p>Start the discussion.</p>}
            {result.status === "ready" &&
                result.data
                    .toSorted((a, b) => a.time - b.time)
                    .map((message) => (
                        <p className="bubble" key={message.id}>
                            {message.text}
                        </p>
                    ))}
            <form
                onSubmit={(event) => {
                    event.preventDefault();
                    if (sending || !text.trim()) return;
                    send(true);
                    run(async () => {
                        try {
                            // This child is open only while its panel is visible.
                            // Show a comment after the discussion has accepted it.
                            await view.actions.post(
                                {
                                    id: crypto.randomUUID(),
                                    text: text.trim(),
                                    time: Math.floor(Date.now() / 1000),
                                },
                                { visibility: "confirmed" }
                            );
                            write((current) => (current === text ? "" : current));
                        } finally {
                            send(false);
                        }
                    });
                }}
            >
                <input
                    placeholder="Write a comment…"
                    aria-label="Comment"
                    value={text}
                    required
                    onChange={(event) => write(event.target.value)}
                    maxLength={300}
                />
                <button className="primary" aria-label="Post comment" disabled={sending} aria-busy={sending}>
                    <Send />
                </button>
            </form>
        </div>
    );
}

function DiscussionView({ doc, app, run }: Pick<AppProps, "app" | "run"> & { doc: Document }) {
    const [thread, show] = useState<Discussion>();
    const [error, fail] = useState(false);
    const { data } = app;
    useEffect(() => {
        let active = true;
        let child: Discussion | undefined;
        void data.open(doc.discussion).then(
            (value) => {
                if (!active) return value.cleanup();
                child = value;
                show(value);
            },
            () => fail(true)
        );
        return () => {
            active = false;
            void child?.cleanup();
        };
    }, [data, doc.discussion]);
    return thread ? (
        <Messages view={thread} run={run} />
    ) : (
        <p>{error ? "Cannot open this discussion." : "Opening discussion…"}</p>
    );
}

function Editor({
    doc,
    app,
    run,
    online,
    draft,
    change,
}: Pick<AppProps, "app" | "run" | "online"> & {
    doc: Document;
    draft?: string;
    change: (id: string, edit: (text: string | undefined) => string | undefined) => void;
}) {
    const [saving, save] = useState(false);
    const [comments, toggle] = useState(false);
    const [copied, note] = useState(false);
    const [reading, read] = useState(false);
    const { preview, reader } = app.manifest.views;
    const page = reading && reader;
    const view = page || preview;
    const fields = { title: doc.title, body: draft ?? doc.body };
    return (
        <article className="editor">
            {page ? (
                <div className="reader">{renderView(page, fields, web)}</div>
            ) : (
                <>
                    <h2>{doc.title}</h2>
                    <textarea
                        aria-label="Document text"
                        value={draft ?? doc.body}
                        onChange={(event) => {
                            const next = event.currentTarget.value;
                            change(doc.id, () => (!saving && next === doc.body ? undefined : next));
                            note(false);
                        }}
                    />
                </>
            )}
            <div className="actions">
                {reader && (
                    <button
                        className="link"
                        onClick={() => {
                            read(!reading);
                            note(false);
                        }}
                    >
                        {reading ? (
                            <>
                                <Pencil /> Edit
                            </>
                        ) : (
                            <>
                                <BookOpen /> Read
                            </>
                        )}
                    </button>
                )}
                <button className="link" onClick={() => toggle(!comments)}>
                    <MessagesSquare />
                    {comments ? "Hide discussion" : "Discuss"}
                </button>
                <span className="spacer" />
                {view && (
                    <button
                        className="link"
                        onClick={() =>
                            run(async () => {
                                await navigator.clipboard.writeText(renderView(view, fields, plainText));
                                note(true);
                            })
                        }
                    >
                        <Copy />
                        {copied ? "Copied" : "Copy"}
                    </button>
                )}
                <button
                    className="primary"
                    disabled={saving || draft === undefined || draft === doc.body}
                    onClick={() =>
                        run(async () => {
                            if (draft === undefined) return;
                            save(true);
                            try {
                                await app.data.actions.edit.enqueue({ id: doc.id, body: draft });
                                change(doc.id, (current) => (current === draft ? undefined : current));
                            } finally {
                                save(false);
                            }
                        })
                    }
                >
                    {saving ? "Saving…" : "Save"}
                </button>
            </div>
            {comments &&
                (online ? (
                    <DiscussionView doc={doc} app={app} run={run} />
                ) : (
                    <p>Reconnect to open the discussion.</p>
                ))}
        </article>
    );
}

export function Documents({ app, run, intent, online }: AppProps) {
    const rows = useLiveQuery(app.data.liveQuery(documents));
    const [choice, select] = useState({ intent, id: intent?.id });
    const [creating, create] = useState(false);
    // A different selection replaces the editor, but shouldn't lose a draft.
    // Each completion only clears the value it actually queued.
    const [drafts, edit] = useState(() => new Map<string, string>());
    const change = (id: string, update: (current?: string) => string | undefined) => {
        edit((previous) => {
            const next = new Map(previous);
            const value = update(previous.get(id));
            if (value === undefined) next.delete(id);
            else next.set(id, value);
            return next;
        });
    };
    if (choice.intent !== intent) select({ intent, id: intent?.id });
    if (rows.status !== "ready")
        return (
            <div className="empty">
                {rows.status === "error" ? "Documents unavailable." : "Loading documents…"}
            </div>
        );
    const items = rows.data.toSorted((a, b) => a.title.localeCompare(b.title));
    const selected = items.find((row) => row.id === choice.id) ?? items[0];
    return (
        <div className="split docs">
            <aside>
                <div className="topline">
                    <h3>Notebook</h3>
                    <button className="icon" aria-label="New document" onClick={() => create(!creating)}>
                        <Plus />
                    </button>
                </div>
                {creating && (
                    <form
                        className="new"
                        onSubmit={(event) => {
                            event.preventDefault();
                            const value = new FormData(event.currentTarget).get("title");
                            const title = typeof value === "string" && value.trim();
                            if (!title) return;
                            const id = crypto.randomUUID();
                            run(async () => {
                                await app.data.actions.newDocument.enqueue({ id, title, body: "" });
                                select({ id, intent });
                                create(false);
                            });
                        }}
                    >
                        <input
                            name="title"
                            aria-label="Document title"
                            placeholder="Title"
                            required
                            maxLength={60}
                        />
                        <button className="secondary">Create</button>
                    </form>
                )}
                <div className="files">
                    {items.map((row) => (
                        <button
                            key={row.id}
                            aria-pressed={row.id === selected?.id}
                            onClick={() => select({ intent, id: row.id })}
                        >
                            <FileText />
                            {row.title}
                            {drafts.has(row.id) && (
                                <span className="dirty" aria-label="Unsaved draft" title="Unsaved draft">
                                    •
                                </span>
                            )}
                        </button>
                    ))}
                </div>
            </aside>
            {selected && (
                <Editor
                    doc={selected}
                    app={app}
                    run={run}
                    online={online}
                    key={selected.id}
                    draft={drafts.get(selected.id)}
                    change={change}
                />
            )}
        </div>
    );
}
