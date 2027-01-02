import { makeOntologyReplica } from "@party-stack/ontology";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { apps, type Catalog } from "./model";
import { encodePage, page, usePageQuery, type PageData } from "./page";
import { renderPage } from "./render";
import { sampleCloud } from "./sample";

function Listing() {
    const rows = usePageQuery(apps, { readFrom: "replica" });
    return <div>{rows?.map((a) => a.title).join(" | ")}</div>;
}
test("nested components automatically preload only the queries read by this request", async () => {
    const html = await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const cloud = yield* sampleCloud();
                const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
                const catalog = yield* makeOntologyReplica<Catalog>({
                    client: localClient(cloud.directory),
                    live: false,
                }).pipe(Effect.provideContext(platform));
                const query = vi.spyOn(catalog.view, "query");
                const rendered = yield* Effect.promise(() =>
                    renderPage(
                        catalog.view,
                        <>
                            <Listing />
                            <Listing />
                        </>,
                        '<div id="root"></div>'
                    )
                );
                expect(query).toHaveBeenCalledTimes(1);
                const data = JSON.parse(
                    rendered.split('id="page" type="application/json">')[1]!.split("</script>")[0]!
                ) as PageData;
                expect(data.replica).toBeDefined();
                const browser = yield* makeOntologyReplica<Catalog>({
                    id: "browser",
                    hydrate: data.replica,
                    client: localClient(cloud.directory),
                    live: false,
                }).pipe(Effect.provideContext(platform));
                const local = yield* browser.query(apps, { readFrom: "local" });
                expect(local).toHaveLength(4);
                return rendered;
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
    expect(html.match(/<div>[^<]*Documents[^<]*<\/div>/g)).toHaveLength(2);
    expect(html.match(/"status":"ready"/g)).toHaveLength(1);
    expect(html).not.toContain("artifact");
});
test("serialized public results cannot close the data element", () => {
    const attempt = "</script><script>alert(1)</script>";
    const data = encodePage({ answers: [[attempt, { status: "loading" }]], replica: attempt });
    expect(data).not.toContain("<");
    expect(JSON.parse(data).answers[0][0]).toEqual(attempt);
});

test("a remounted component cannot resurrect the server snapshot after live data arrived", async () => {
    await Effect.runPromise(
        Effect.scoped(
            Effect.gen(function* () {
                const cloud = yield* sampleCloud();
                const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
                const catalog = yield* makeOntologyReplica<Catalog>({
                    client: localClient(cloud.directory),
                }).pipe(Effect.provideContext(platform));
                yield* Effect.promise(async () => {
                    const server = page(catalog.view);
                    const initial = server.handle(apps);
                    try {
                        initial.rendered();
                    } catch (read) {
                        await read;
                    }
                    const seed = server.dehydrate().answers;
                    expect(seed).toHaveLength(1);
                    const browser = page(catalog.view, seed);
                    const first = browser.handle(apps);
                    expect(first.snapshot()).toBe(initial.rendered());
                    const unsubscribe = first.subscribe(() => {});
                    try {
                        await vi.waitFor(() => {
                            expect(first.snapshot().status).toBe("ready");
                            expect(first.snapshot()).not.toBe(initial.rendered());
                        });
                    } finally {
                        unsubscribe();
                    }
                    expect(browser.handle(apps).snapshot().status).toBe("loading");
                    // A sibling can still hydrate old markup from the immutable render.
                    expect(browser.handle(apps).rendered()).toBe(initial.rendered());
                });
            }).pipe(Effect.provide(Platform.layer(MemoryRuntime.layer)))
        )
    );
});
