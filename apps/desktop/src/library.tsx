import {
    Check,
    CircleAlert,
    CloudDownload,
    Download,
    ExternalLink,
    MoreHorizontal,
    Plus,
    RefreshCw,
    Trash2,
    WifiOff,
    X,
} from "lucide-react";
import { useState } from "react";
import { Icon, Art, names } from "./art";
import { appIds as ids, grants, type AppId } from "./artifact";
import { eligible } from "./connections";
import type { Desktop, Snapshot } from "./desktop";
import type { App } from "./model";

export interface Controls {
    desktop?: Desktop;
    snapshot: Snapshot;
    open: (id: AppId) => void;
    run: (request: () => Promise<unknown>) => void;
    online: boolean;
}

export function Library({ rows, controls }: { rows: readonly App[] | undefined; controls: Controls }) {
    const { desktop, snapshot, open, run, online } = controls;
    const [details, show] = useState<AppId>();
    const [share, choose] = useState(false);
    const [saving, save] = useState(false);
    // Closing the sheet acknowledges the local write. The package transfer
    // can then resume independently, even after closing the entire browser.
    const apply = (change: () => Promise<unknown>) => {
        save(true);
        run(async () => {
            try {
                await change();
            } finally {
                show(undefined);
                save(false);
            }
        });
    };
    const selected = rows?.find((row) => row.id === details);
    const inspect = (id: AppId) => {
        choose(false);
        show(id);
    };
    const chosen = details && snapshot.apps[details];
    const current = chosen?.current;
    const update = selected && chosen && chosen.installation.active !== chosen.installation.desired;
    const classes = "panel library" + (details ? " inspecting" : "");
    return (
        <div className={classes}>
            <div className="library-list" inert={Boolean(details)}>
                <div className="lead">
                    <div>
                        <h1>Make it yours</h1>
                        <p>Pick a few apps for your desktop. Open them here or offline.</p>
                    </div>
                </div>
                {!rows ? (
                    <div className="empty">Opening the library…</div>
                ) : (
                    <div className="cards">
                        {ids.map((id) => {
                            const row = rows.find((r) => r.id === id);
                            if (!row) return null;
                            const slot = snapshot.apps[id];
                            const installed = slot?.current;
                            return (
                                <article key={id} className="store-card">
                                    <button
                                        className="art-button"
                                        aria-label={"About " + row.title}
                                        onClick={() => inspect(id)}
                                    >
                                        <Art id={id} />
                                    </button>
                                    <div className="card-body">
                                        <h2>{row.title}</h2>
                                        <p>{row.description}</p>
                                        <div className="actions">
                                            {installed ? (
                                                <button className="primary" onClick={() => open(id)}>
                                                    Open <ExternalLink size={15} />
                                                </button>
                                            ) : (
                                                <button
                                                    className="primary"
                                                    onClick={() => inspect(id)}
                                                    disabled={Boolean(slot && !slot.error)}
                                                >
                                                    {slot?.error ? (
                                                        <>
                                                            <CircleAlert /> Details
                                                        </>
                                                    ) : slot ? (
                                                        <>
                                                            <RefreshCw className="spin" /> Installing
                                                        </>
                                                    ) : (
                                                        <>
                                                            <Plus /> Install
                                                        </>
                                                    )}
                                                </button>
                                            )}
                                            {slot && (
                                                <button
                                                    className="icon"
                                                    aria-label={"Manage " + row.title}
                                                    onClick={() => inspect(id)}
                                                >
                                                    <MoreHorizontal />
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                </article>
                            );
                        })}
                    </div>
                )}
                <div className="library-footer">
                    <span>
                        <Check /> {ids.filter((id) => snapshot.apps[id]?.current).length} of {ids.length}{" "}
                        installed
                    </span>
                    <span>
                        <CloudDownload /> {snapshot.audio.size}{" "}
                        {snapshot.audio.size === 1 ? "track" : "tracks"} saved or pending
                    </span>
                </div>
            </div>
            {selected && details && (
                <dialog
                    aria-label={selected.title + " details"}
                    className="sheet"
                    ref={(dialog) => {
                        if (dialog && !dialog.open) dialog.showModal();
                    }}
                    onClose={() => show(undefined)}
                    closedby={saving ? "none" : "any"}
                    aria-busy={saving}
                >
                    <button
                        className="icon dismiss"
                        disabled={saving}
                        onClick={() => show(undefined)}
                        aria-label="Close details"
                    >
                        <X />
                    </button>
                    <Icon id={details} />
                    <h2>{selected.title}</h2>
                    <p>{selected.description}</p>
                    {chosen ? (
                        <div className="facts">
                            <div>
                                <span>Version</span>
                                <b>{current ? "v" + current.manifest.version : "Installing"}</b>
                            </div>
                            <div>
                                <span>Workspace</span>
                                <b>
                                    {grants[details].main === "web"
                                        ? "No access"
                                        : chosen.installation.group
                                          ? "Writers group"
                                          : "Private"}
                                </b>
                            </div>
                            {chosen.error ? (
                                <p role="alert">{chosen.error}</p>
                            ) : update ? (
                                <p>{online ? "Waiting for download…" : "Download will resume online."}</p>
                            ) : null}
                        </div>
                    ) : (
                        <div className="facts">
                            {eligible(details) ? (
                                <label
                                    className="group"
                                    htmlFor="join-writers"
                                    aria-label="Join the Writers group"
                                >
                                    <input
                                        type="checkbox"
                                        disabled={saving}
                                        id="join-writers"
                                        checked={share}
                                        onChange={(event) => choose(event.target.checked)}
                                    />
                                    <span>
                                        <b>Join the Writers group</b>
                                        <small>
                                            Share cached data and pending edits with opted-in Issues and
                                            Documents on this device. Leave unchecked for a private replica.
                                        </small>
                                    </span>
                                </label>
                            ) : grants[details].main === "web" ? (
                                <p>This web app works offline. It has no access to your workspace.</p>
                            ) : (
                                <p>
                                    Music uses its own private replica. Save tracks individually to listen
                                    offline.
                                </p>
                            )}
                        </div>
                    )}
                    {current?.data && (
                        <Pending
                            key={details}
                            app={current}
                            run={run}
                            shared={Object.values(snapshot.apps).some(
                                (other) => other !== chosen && other.current?.data === current.data
                            )}
                        />
                    )}
                    {!online && !chosen && (
                        <p className="note">
                            <WifiOff /> Connect to install an app.
                        </p>
                    )}
                    {saving ? (
                        <output className="note">Saving on this device…</output>
                    ) : (
                        desktop && (
                            <div className="actions">
                                {!chosen ? (
                                    <button
                                        className="primary"
                                        disabled={!online}
                                        onClick={() =>
                                            apply(() => desktop.install(details, selected.release, share))
                                        }
                                    >
                                        <Download /> Install {selected.title}
                                    </button>
                                ) : (
                                    <>
                                        {current &&
                                            chosen.installation.active !== selected.latest &&
                                            !update && (
                                                <button
                                                    className="primary"
                                                    onClick={() =>
                                                        apply(() => desktop.request(details, selected.latest))
                                                    }
                                                >
                                                    <Download /> Update to v2
                                                </button>
                                            )}
                                        {current &&
                                            (update || chosen.installation.active !== selected.release) && (
                                                <button
                                                    className="secondary"
                                                    onClick={() =>
                                                        apply(() =>
                                                            desktop.request(
                                                                details,
                                                                update
                                                                    ? chosen.installation.active
                                                                    : selected.release
                                                            )
                                                        )
                                                    }
                                                >
                                                    {update ? "Cancel update" : "Restore v1"}
                                                </button>
                                            )}
                                        <button
                                            className="link danger"
                                            onClick={() => apply(() => desktop.uninstall(details))}
                                        >
                                            <Trash2 /> {current ? "Uninstall" : "Cancel"}
                                        </button>
                                    </>
                                )}
                            </div>
                        )
                    )}
                </dialog>
            )}
        </div>
    );
}

export function Downloads({ snapshot, open }: Controls) {
    return (
        <div className="panel">
            <h1>On this device</h1>
            <p>Installed apps keep their data available offline.</p>
            <div className="rows">
                {ids.map((id) => {
                    const slot = snapshot.apps[id];
                    if (!slot) return null;
                    const app = slot.current;
                    return (
                        <button key={id} className="entry" disabled={!app} onClick={() => open(id)}>
                            <Icon id={id} />
                            <span>
                                <strong>{names[id]}</strong>
                                <small>
                                    {grants[id].main === "web"
                                        ? "Offline web app"
                                        : slot.installation.group
                                          ? "Writers group"
                                          : "Private replica"}
                                </small>
                            </span>
                            <span className="right">{app ? "v" + app.manifest.version : "Installing"}</span>
                        </button>
                    );
                })}
            </div>
            {Object.keys(snapshot.apps).length === 0 ? (
                <div className="empty">No apps installed yet.</div>
            ) : null}
            {snapshot.apps.music?.current?.data && (
                <SavedTracks {...{ snapshot, open }} player={snapshot.apps.music.current} />
            )}
        </div>
    );
}

import { useLiveQuery } from "@party-stack/ontology-react";
import { tracks } from "./model";
import type { RunningApp } from "./desktop";

function SavedTracks({
    player,
    snapshot,
    open,
}: {
    player: RunningApp;
    snapshot: Snapshot;
    open: Controls["open"];
}) {
    const rows = useLiveQuery(player.data.liveQuery(tracks));
    return (
        <>
            <h2>Soundscapes</h2>
            {snapshot.audio.size === 0 ? <p>Save a track in Music to listen offline.</p> : null}
            {rows.status === "ready" &&
                rows.data.map(
                    (track) =>
                        snapshot.audio.has(track.id) && (
                            <button key={track.id} className="entry" onClick={() => open("music")}>
                                <Download />
                                {track.title}
                                <span className="right">{snapshot.audio.get(track.id)}</span>
                            </button>
                        )
                )}
        </>
    );
}

// The queue belongs to a replica. Removing one member of a group never
// implies permission to cancel edits for the remaining apps.
function Pending({ app, shared, run }: { app: RunningApp; shared: boolean; run: Controls["run"] }) {
    const edits = useLiveQuery(app.data.outbox.entries);
    const [selected, choose] = useState<string>();
    if (edits.status !== "ready" || !edits.data.length) return null;
    if (shared) return <p className="note">Other apps in this group will keep your pending edits.</p>;
    return (
        <section aria-label="Pending edits" className="pending-edits">
            <strong>Pending edits</strong>
            <p>
                Sync or discard these edits before uninstalling. Discarding a local edit cannot undo a change
                already saved on the server.
            </p>
            {edits.data.map(({ id, request, status, sequence }) => (
                <div key={id}>
                    <span>
                        {request.actionTypeName} · #{sequence}
                    </span>
                    {status === "sending" || status === "acknowledged" ? (
                        <small>Syncing…</small>
                    ) : selected === id ? (
                        <>
                            <button className="link" onClick={() => choose(undefined)}>
                                Keep
                            </button>
                            <button
                                className="link danger"
                                onClick={() => {
                                    choose(undefined);
                                    run(() => app.data.outbox.remove(id));
                                }}
                            >
                                Confirm discard
                            </button>
                        </>
                    ) : (
                        <button className="link danger" onClick={() => choose(id)}>
                            Discard
                        </button>
                    )}
                </div>
            ))}
        </section>
    );
}
