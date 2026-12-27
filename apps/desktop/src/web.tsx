import { mountWebApp, type WebAppDevtools } from "@party-stack/web-apps/shell";
import { Activity, ChevronDown, ChevronUp } from "lucide-react";
import { useRef, useEffect, useState, useSyncExternalStore } from "react";
import type { HostedReplica } from "@party-stack/ontology-host";

function Inspector({ tools }: { tools: WebAppDevtools }) {
    const stats = useSyncExternalStore(tools.subscribe, tools.getSnapshot);
    const [visible, show] = useState(false);
    return (
        <aside className="inspector" aria-label="App connection">
            <button onClick={() => show(!visible)} aria-expanded={visible} aria-label="Replica inspector">
                <Activity size={15} /> Replica inspector
                <span>{stats.phase}</span>
                {visible ? <ChevronDown size={15} /> : <ChevronUp size={15} />}
            </button>
            {visible && (
                <section aria-label="Replica activity">
                    <p>
                        Listening journal · {stats.requests} requests · {stats.denied} denied
                        {stats.readyMs !== undefined && " · " + stats.readyMs + " ms to first view"}
                    </p>
                    <ul>
                        {Object.entries(stats.operations).map(([key, count]) => (
                            <li key={key}>
                                <code>{key}</code> {count}
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </aside>
    );
}
export function Embedded({ html, open }: { html: string; open: HostedReplica["view"] }) {
    const target = useRef<HTMLDivElement>(null);
    const [tools, setTools] = useState<WebAppDevtools>();
    const [error, report] = useState<Error>();
    useEffect(() => {
        const app = mountWebApp({
            html,
            open,
            container: target.current!,
            title: "Field Guide web app",
            onError: report,
        });
        app.frame.className = "web-app";
        setTools(app.devtools);
        return () => {
            void app.dispose();
        };
    }, [html, open]);
    return (
        <div className="embedded">
            {error && <p role="alert">{error.message}</p>}
            <div ref={target} />
            {tools && <Inspector tools={tools} />}
        </div>
    );
}
