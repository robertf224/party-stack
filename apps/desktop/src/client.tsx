import { httpClient } from "@party-stack/ontology/http";
import { webPlatform } from "@party-stack/web-runtime";
import { Effect, Exit, Layer, Scope } from "effect";
import { createRoot, hydrateRoot } from "react-dom/client";
import { makeDesktop } from "./desktop";
import { Page, page, type PageData } from "./page";
import { Shell } from "./shell";
import "./style.css";

const root = document.getElementById("root")!;
const scope = Effect.runSync(Scope.make());
const start = Effect.gen(function* () {
    const context = yield* Layer.build(webPlatform());
    const seed = document.getElementById("page");
    const payload = seed ? (JSON.parse(seed.textContent!) as PageData) : undefined;
    const desktop = yield* makeDesktop(
        { site: location.origin, user: "visitor" },
        (name, options) =>
            Effect.flatMap(httpClient(location.origin + "/api/" + name), (client) =>
                client.ontology(undefined, options)
            ),
        payload?.replica
    ).pipe(Effect.provideContext(context));
    const data = page(desktop.catalog, payload?.answers ?? []);
    const tree = (
        <Page value={data}>
            <Shell desktop={desktop} />
        </Page>
    );
    const app = seed ? hydrateRoot(root, tree) : createRoot(root);
    if (!seed) app.render(tree);
    yield* Effect.addFinalizer(() => Effect.sync(() => app.unmount()));
});

if ("serviceWorker" in navigator)
    void navigator.serviceWorker
        .register("/offline.js")
        .catch((error) => console.warn("Offline launch unavailable", error));
const close = () => Effect.runPromise(Scope.close(scope, Exit.void));
window.addEventListener("pagehide", (event) => {
    if (!event.persisted) void close();
});
try {
    await Effect.runPromise(Scope.provide(start, scope));
} catch (error) {
    await close();
    console.error(error);
    root.textContent = "Daybreak could not open this profile. Check your connection and reload.";
}
