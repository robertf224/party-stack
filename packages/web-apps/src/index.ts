import {
    createOntologyReplica,
    type OntologyDefinition,
    type OntologyIR,
    type OntologyReplica,
    type OntologyReplicaWrites,
} from "@party-stack/ontology";
import { workerClient } from "@party-stack/ontology/worker";
import { channel, meta, path, timeout, title } from "./protocol.js";

export interface WebApp<O extends OntologyDefinition> {
    /** A normal in-memory replica backed by the one view the shell granted. */
    readonly ontology: OntologyReplica<O>;
    readonly initialPath: string;
    /** Signal that the first screen has rendered. */
    readonly ready: () => void;
    readonly setTitle: (title: string) => void;
    readonly navigate: (path: string, options?: { readonly replace?: boolean }) => void;
    readonly onNavigate: (listener: (path: string) => void) => () => void;
    readonly cleanup: () => Promise<void>;
}

export interface ConnectOptions<O extends OntologyDefinition> {
    /** Optional contract check in addition to the model inferred by the SDK. */
    readonly ir?: OntologyIR & { readonly Type?: O };
    readonly writes?: OntologyReplicaWrites;
    readonly timeoutMs?: number;
}

/** For shells with a native MessagePort bridge. Browser apps normally use connect(). */
export function connectPort<O extends OntologyDefinition = OntologyDefinition>(
    port: MessagePort,
    options: ConnectOptions<O> = {}
): Promise<OntologyReplica<O>> {
    return createOntologyReplica<O>({
        client: workerClient(() => port, { connectionTimeoutMs: timeout(options.timeoutMs) }),
        ir: options.ir,
        writes: options.writes,
    });
}

/** Claim this document's invitation once. Transfer both fresh ports outwards.
 * A subsequent document in the same frame never receives an unsolicited grant. */
export async function connect<O extends OntologyDefinition = OntologyDefinition>(
    options: ConnectOptions<O> = {}
): Promise<WebApp<O>> {
    const ms = timeout(options.timeoutMs);
    const invite = document.querySelector<HTMLMetaElement>('meta[name="' + meta + '"]');
    if (parent === window || !invite?.content || location.protocol !== "about:")
        throw new Error("Open this document through a Party Stack shell.");
    const nonce = invite.content;
    invite.remove();
    const rpc = new MessageChannel();
    const control = new MessageChannel();
    const port = control.port1;
    const listeners = new Set<(path: string) => void>();
    try {
        const initialPath = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Shell did not respond.")), ms);
            port.onmessage = ({ data }) => {
                clearTimeout(timer);
                if (data?.type === "start" && path(data.path)) resolve(data.path);
                else reject(new Error("Shell refused the app connection."));
            };
            parent.postMessage({ type: channel, nonce }, "*", [rpc.port2, control.port2]);
        });
        port.onmessage = ({ data }) => {
            if (data?.type === "navigate" && path(data.path))
                for (const listener of listeners) listener(data.path);
        };
        const ontology = await connectPort(rpc.port1, options);
        let closing: Promise<void> | undefined;
        const cleanup = () =>
            (closing ??= ontology.cleanup().finally(() => {
                listeners.clear();
                port.postMessage({ type: "close" });
                port.close();
                window.removeEventListener("pagehide", cleanup);
            }));
        window.addEventListener("pagehide", cleanup, { once: true });
        return {
            ontology,
            initialPath,
            ready: () => port.postMessage({ type: "ready" }),
            setTitle(value) {
                if (!title(value)) throw new Error("Invalid app title.");
                port.postMessage({ type: "title", title: value });
            },
            navigate(value, { replace = false } = {}) {
                if (!path(value)) throw new Error("Use an app-relative path.");
                port.postMessage({ type: "navigate", path: value, replace });
            },
            onNavigate(listener) {
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
            cleanup,
        };
    } catch (error) {
        port.postMessage({ type: "close" });
        port.close();
        rpc.port1.close();
        throw error;
    }
}
