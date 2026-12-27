import { CloudOff, Download, Sun, Wifi, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Application } from "./apps";
import { Icon, names, type WindowId } from "./art";
import { appIds, type Intent } from "./artifact";
import { handler, initial, type Desktop } from "./desktop";
import { Preview } from "./documents";
import { Downloads, Library, type Controls } from "./library";
import { apps } from "./model";
import { usePageQuery } from "./page";
import { Embedded } from "./web";
import { Frame, type WindowState } from "./window";

const subscribe = () => () => {};
const serverState = () => initial;
const samples: WindowId[] = ["library", ...appIds, "downloads"];

function useOnline(desktop?: Desktop) {
    const [connected, set] = useState(true);
    useEffect(() => {
        const read = () => {
            set(navigator.onLine);
            if (navigator.onLine) desktop?.retry();
        };
        window.addEventListener("online", read);
        window.addEventListener("offline", read);
        read();
        return () => {
            window.removeEventListener("online", read);
            window.removeEventListener("offline", read);
        };
    }, [desktop]);
    return connected;
}

function Clock() {
    const [now, set] = useState<Date>();
    useEffect(() => {
        const tick = () => set(new Date());
        tick();
        const timer = setInterval(tick, 10000);
        return () => clearInterval(timer);
    }, []);
    return (
        <time>
            {now?.toLocaleString(undefined, {
                weekday: "short",
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
            })}
        </time>
    );
}

export function Shell({ desktop }: { desktop?: Desktop }) {
    const rows = usePageQuery(apps, { readFrom: "replica" });
    const snapshot = useSyncExternalStore(
        desktop?.subscribe ?? subscribe,
        desktop?.getSnapshot ?? serverState,
        serverState
    );
    const online = useOnline(desktop);
    const interactive = useSyncExternalStore(
        subscribe,
        () => true,
        () => false
    );
    const [windows, arrange] = useState<WindowState[]>([{ id: "library" }]);
    const [error, report] = useState<string>();
    const notice = error ?? snapshot.error;
    const visible = windows.filter(
        ({ id }) => id === "library" || id === "downloads" || snapshot.apps[id]?.current
    );
    const front = visible.findLast((w) => !w.hidden)?.id;
    const open = (id: WindowId, intent?: Intent) =>
        arrange((previous) => {
            const exists = previous.find((w) => w.id === id);
            if (!intent && exists === previous.at(-1) && exists && !exists.hidden) return previous;
            return [
                ...previous.filter((w) => w.id !== id),
                { ...exists, id, hidden: false, ...(intent && { intent }) },
            ];
        });
    const launch = (intent: Intent) => {
        const target = handler(snapshot, intent);
        if (target) open(target.manifest.app, intent);
        else open("library");
    };
    const run: Controls["run"] = (request) => {
        report(undefined);
        void Promise.resolve()
            .then(request)
            .catch((cause: unknown) =>
                report(cause instanceof Error ? cause.message : "Could not finish this operation.")
            );
    };
    const controls = { desktop, snapshot, run, open, online };
    const installed = (id: WindowId) => id === "library" || id === "downloads" || snapshot.apps[id]?.current;
    return (
        <div className="desktop" inert={!interactive}>
            <header className="menu">
                <button className="brand" onClick={() => open("library")}>
                    <Sun size={22} strokeWidth={2.5} /> Daybreak
                </button>
                <button onClick={() => open("library")}>App Library</button>
                <button onClick={() => open("downloads")}>
                    <Download size={15} /> Downloads
                </button>
                <span className="spacer" />
                <span className="network">
                    {online ? (
                        <>
                            <Wifi size={16} /> Online
                        </>
                    ) : (
                        <>
                            <CloudOff size={16} /> Offline
                        </>
                    )}
                </span>
                <Clock />
            </header>
            <main className="stage">
                {visible.map((state) => {
                    const id = state.id;
                    const app =
                        id === "library" || id === "downloads" ? undefined : snapshot.apps[id]?.current;
                    return (
                        <Frame
                            key={id}
                            state={state}
                            front={front === id}
                            focus={() => open(id)}
                            close={() => arrange((list) => list.filter((w) => w.id !== id))}
                            hide={() =>
                                arrange((list) => list.map((w) => (w.id === id ? { ...w, hidden: true } : w)))
                            }
                        >
                            {id === "library" ? (
                                <Library rows={rows} controls={controls} />
                            ) : id === "downloads" ? (
                                <Downloads {...controls} />
                            ) : app && !app.data && app.open ? (
                                <Embedded html={app.html} open={app.open} key={app.manifest.version} />
                            ) : app && !app.data ? (
                                <iframe
                                    title="Field Guide web app"
                                    sandbox=""
                                    className="web-app"
                                    referrerPolicy="no-referrer"
                                    srcDoc={
                                        "<!doctype html><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">" +
                                        app.html
                                    }
                                />
                            ) : app?.data && desktop ? (
                                <Application
                                    app={app}
                                    preview={(id) => {
                                        const intent = { type: "Document", id } as const;
                                        return (
                                            <Preview
                                                intent={intent}
                                                provider={handler(snapshot, intent)}
                                                open={launch}
                                            />
                                        );
                                    }}
                                    downloads={{
                                        audio: snapshot.audio,
                                        download: desktop.download,
                                        remove: desktop.remove,
                                    }}
                                    intent={state.intent}
                                    run={run}
                                    online={online}
                                />
                            ) : null}
                        </Frame>
                    );
                })}
                {notice && (
                    <div className="toast" role="alert">
                        {notice}
                        <button
                            className="icon"
                            aria-label="Dismiss"
                            onClick={() => {
                                report(undefined);
                                desktop?.retry();
                            }}
                        >
                            <X />
                        </button>
                    </div>
                )}
            </main>
            <nav className="dock" aria-label="Dock">
                {samples.filter(installed).map((id) => (
                    <button
                        key={id}
                        data-running={visible.some((w) => w.id === id)}
                        aria-label={names[id]}
                        aria-current={front === id ? true : undefined}
                        onClick={() => open(id)}
                    >
                        <Icon id={id} />
                        <span className="tip">{names[id]}</span>
                    </button>
                ))}
            </nav>
        </div>
    );
}
