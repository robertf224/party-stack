import { makeOntologyReplica } from "@party-stack/ontology";
import { httpClient } from "@party-stack/ontology/http";
import { localClient } from "@party-stack/ontology/local";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { packageWebApp } from "@party-stack/web-apps/archive";
import { Effect, Layer } from "effect";
import { expect, test } from "vite-plus/test";
import { loadPackage } from "./install";
import { apps, releases, documents, messages, type Catalog, type Workspace } from "./model";
import { sampleCloud } from "./sample";

const memory = () => Platform.layer(MemoryRuntime.layer);
test(
    "published artifacts are readable over HTTP, publishing actions are private, and document discussions stay separate",
    () =>
        Effect.gen(function* () {
            const cloud = yield* sampleCloud();
            const clientPlatform = yield* Layer.build(memory());
            const store = yield* makeOntologyReplica<Catalog>({
                client: httpClient("https://example.test/catalog", {
                    fetch: async (input, init) => cloud.api.fetch(new Request(input, init)),
                }),
                live: false,
            }).pipe(Effect.provideContext(clientPlatform));
            expect((yield* store.query(apps)).map((a) => a.id).sort()).toEqual([
                "documents",
                "guide",
                "issues",
                "music",
            ]);
            expect(store.view.ir.actionTypes).toHaveLength(0);
            expect(store.view.ir.objectTypes.map((type) => type.name).sort()).toEqual([
                "App",
                "Asset",
                "Release",
            ]);
            const revisions = yield* store.query(releases);
            expect(revisions).toHaveLength(8);
            for (const revision of revisions) {
                const parsed = yield* Effect.promise(async () => loadPackage(store.view, revision));
                expect(parsed.version).toEqual(revision.version);
            }
            const team = yield* makeOntologyReplica<Workspace>({
                client: localClient(cloud.team),
            }).pipe(Effect.provideContext(clientPlatform));
            expect(team.view.ir.actionTypes.map((a) => a.name).sort()).toEqual([
                "edit",
                "newDocument",
                "newIssue",
                "setDone",
            ]);
            expect(team.view.ir.actionTypes.find((a) => a.name === "edit")?.prediction?.edits).toHaveLength(
                1
            );
            const [first, second] = yield* team.query(documents, { readFrom: "replica" });
            const a = yield* team.open(first!.discussion);
            const b = yield* team.open(second!.discussion);
            yield* a.actions.post({ id: "greeting", text: "hello", time: 1 });
            expect(yield* a.query(messages)).toHaveLength(1);
            expect(yield* b.query(messages)).toEqual([]);
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);

test("file routes expose the immutable public revision and respect conditional GET", () =>
    Effect.gen(function* () {
        const body = new Uint8Array(
            packageWebApp({ html: "<body>hello</body>", script: "window.name='guide'" })
        );
        const cloud = yield* sampleCloud({ journal: new Blob([body]) });
        yield* Effect.promise(async () => {
            const get = (path: string, init?: RequestInit) => cloud.api.request(path, init);
            const alias = await get("/apps/guide@2");
            expect(alias.status).toBe(307);
            const url = alias.headers.get("location")!;
            expect(url).toMatch(/^\/apps\/guide@2\/[a-f0-9]{64}\/index\.html$/);
            const home = await get(url);
            expect(await home.text()).toContain('src="./app.js"');
            expect(home.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
            const js = url.replace("index.html", "app.js");
            const script = await get(js);
            expect(await script.text()).toBe("window.name='guide'");
            expect(script.headers.get("cache-control")).toContain("immutable");
            expect(
                (await get(js, { headers: { "If-None-Match": script.headers.get("etag")! } })).status
            ).toBe(304);
            const head = await get(js, { method: "HEAD" });
            expect(head.headers.get("Content-Length")).toBe(script.headers.get("Content-Length"));
            expect(await head.text()).toBe("");
            for (const hidden of [
                js.replace("guide@2", "guide@1"),
                js.replace("app.js", "source.zip"),
                "/apps/issues@1",
                "/apps/guide@3",
            ])
                expect((await get(hidden)).status).toBe(404);
        });
    }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise));
