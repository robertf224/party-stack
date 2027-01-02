import { layerMessagePort } from "@effect/platform-browser/BrowserWorkerRunner";
import { BackendError } from "@party-stack/ontology-backend";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { serveOntologyWorker } from "@party-stack/ontology-server/rpc/worker";
import { Cause, Effect, Exit, Fiber, type Scope } from "effect";
import { inspect, type WebAppDevtools } from "./devtools.js";
import { handshake, frameDocument, path, timeout, title } from "./protocol.js";
import type { BoundOntology } from "@party-stack/ontology-host";
import type { OntologyRpcRequest } from "@party-stack/ontology-server/rpc";

export type { Activity, Phase, WebAppDevtools } from "./devtools.js";

/** Publish exactly one authenticated view. The frame cannot name another
 * target, traverse a reference or administer the shell's replica. */
export const serveWebAppPort = Effect.fn("WebApp.serve")(function* (
    port: MessagePort,
    view: BoundOntology,
    observe?: (operation: OntologyRpcRequest["operation"], allowed: boolean) => void
) {
    yield* Effect.addFinalizer(() => Effect.sync(() => port.close()));
    const server = yield* makeOntologyServer({ bind: () => Effect.succeed(view), enableRealtime: true });
    const { options } = yield* server.bind("");
    // Serve the fixed endpoint. Do not expose the router or its reference resolver.
    return yield* serveOntologyWorker({
        ...options,
        authorize: (request, headers) => {
            const access =
                headers["x-party-stack-ontology"] || headers["x-party-stack-ontology-references"]
                    ? Effect.fail(
                          new BackendError({
                              operation: request.operation,
                              kind: "NotFound",
                              retryable: false,
                              message: "Resource not found.",
                              actionOutcome: "not-committed",
                          })
                      )
                    : options.authorize(request, headers);
            return observe
                ? access.pipe(
                      Effect.onExit((result) =>
                          Effect.sync(() => observe(request.operation, Exit.isSuccess(result)))
                      )
                  )
                : access;
        },
    }).pipe(Effect.provide(layerMessagePort(port)));
});

export interface WebAppOptions {
    readonly container: HTMLElement;
    readonly title: string;
    /** A verified, self-contained app release. */
    readonly html: string;
    /** Acquired once after the frame proves possession of its invitation.
     * Always derive this from trusted shell state. */
    readonly open: Effect.Effect<BoundOntology, unknown, Scope.Scope>;
    readonly initialPath?: string;
    readonly timeoutMs?: number;
    readonly onNavigate?: (path: string, replace: boolean) => void;
    readonly onTitle?: (title: string) => void;
    readonly onReady?: () => void;
    readonly onError?: (error: Error) => void;
}
export interface MountedWebApp {
    readonly frame: HTMLIFrameElement;
    readonly devtools: WebAppDevtools;
    readonly navigate: (path: string) => void;
    readonly dispose: () => Promise<void>;
}

/** Give each document its own invitation, RPC scope and control channel.
 * Unmounting releases the view, including in-flight startup or live queries. */
export function mountWebApp(options: WebAppOptions): MountedWebApp {
    const initialPath = options.initialPath ?? "/";
    if (!path(initialPath)) throw new Error("Use an app-relative path.");
    const ms = timeout(options.timeoutMs);
    const nonce = crypto.randomUUID();
    const tools = inspect();
    const frame = document.createElement("iframe");
    frame.title = options.title;
    frame.sandbox.add("allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.srcdoc = frameDocument(options.html, nonce);
    let control: MessagePort | undefined;
    let rpc: MessagePort | undefined;
    let stop: (() => Promise<void>) | undefined;
    let closing: Promise<void> | undefined;
    let loaded = false;
    let ready = false;
    let current = initialPath;
    const timer = setTimeout(() => abort("App startup timed out."), ms);
    const load = () => {
        if (loaded) abort("The app left its original document.");
        loaded = true;
    };
    function abort(message: string) {
        if (closing) return;
        void dispose();
        tools.phase("failed");
        options.onError?.(new Error(message));
    }
    function dispose() {
        if (closing) return closing;
        clearTimeout(timer);
        window.removeEventListener("message", accept);
        frame.removeEventListener("load", load);
        control?.close();
        rpc?.close();
        frame.remove();
        closing = Promise.resolve()
            .then(stop)
            .then(() => tools.phase("closed"));
        return closing;
    }
    function command(event: MessageEvent) {
        if (closing) return;
        const data = event.data;
        switch (data?.type) {
            case "ready":
                if (ready) return;
                ready = true;
                clearTimeout(timer);
                tools.phase("ready");
                options.onReady?.();
                break;
            case "title":
                if (title(data.title)) options.onTitle?.(data.title);
                break;
            case "navigate":
                if (path(data.path) && typeof data.replace === "boolean") {
                    current = data.path;
                    options.onNavigate?.(current, data.replace);
                }
                break;
            case "close":
                void dispose();
        }
    }
    function accept(event: MessageEvent) {
        if (closing || control || !handshake(event, frame.contentWindow, nonce)) return;
        window.removeEventListener("message", accept);
        const [transport, commands] = event.ports as readonly [MessagePort, MessagePort];
        control = commands;
        rpc = transport;
        const serve = Effect.gen(function* () {
            const view = yield* options.open;
            const server = yield* serveWebAppPort(transport, view, tools.admit);
            commands.onmessage = command;
            commands.postMessage({ type: "start", path: current });
            tools.phase("connected");
            yield* Fiber.join(server);
        }).pipe(Effect.scoped);
        const fiber = Effect.runFork(serve);
        stop = () => Effect.runPromise(Fiber.interrupt(fiber));
        fiber.addObserver((result) => {
            if (closing) return;
            if (Exit.isFailure(result) && !Cause.hasInterruptsOnly(result.cause)) {
                commands.postMessage({ type: "failed" });
                abort("The app connection failed.");
            } else void dispose();
        });
    }
    window.addEventListener("message", accept);
    frame.addEventListener("load", load);
    options.container.appendChild(frame);
    return {
        frame,
        devtools: { subscribe: tools.subscribe, getSnapshot: tools.getSnapshot },
        navigate(value) {
            if (!path(value)) throw new Error("Use an app-relative path.");
            current = value;
            if (tools.getSnapshot().phase !== "starting")
                control?.postMessage({ type: "navigate", path: value });
        },
        dispose,
    };
}
