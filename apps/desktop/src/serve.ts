import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { nodePlatform } from "@party-stack/node-runtime";
import { makeOntologyReplica } from "@party-stack/ontology";
import { localClient } from "@party-stack/ontology/local";
import { decodeRelease } from "@party-stack/ontology/module";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { Effect, Layer } from "effect";
import { Hono } from "hono";
import { createElement } from "react";
import { makeCloud } from "./cloud";
import { renderPage } from "./render";
import { Shell } from "./shell";
import type { Catalog } from "./model";

const root = "./dist/client";
const archive = async (name: string) =>
    new Blob([new Uint8Array(await readFile("./dist/packages/" + name + ".zip"))], {
        type: "application/zip",
    });
const archives = { guide: await archive("field-guide"), journal: await archive("journal") };
const publisher = decodeRelease(await readFile("./dist/packages/catalog.json", "utf8"));
const template = await readFile(root + "/index.html", "utf8");
const assets = (await readdir(root + "/assets"))
    .filter((file) => !file.endsWith(".map"))
    .map((file) => "/assets/" + file);
const worker = await readFile(root + "/offline.js", "utf8");
// All files under /assets are content addressed by Vite.
const revision = createHash("sha256")
    .update(template)
    .update(worker)
    .update(await readFile(root + "/dawn.svg"))
    .update(JSON.stringify(assets.sort()))
    .digest("hex");

const main = Effect.gen(function* () {
    const cloud = yield* makeCloud(publisher, archives);
    const render = Effect.scoped(
        Effect.gen(function* () {
            // Each request gets a fresh, in-memory replica of the projected public catalog.
            const platform = yield* Layer.build(Platform.layer(MemoryRuntime.layer));
            const catalog = yield* makeOntologyReplica<Catalog>({
                client: localClient(cloud.directory),
                live: false,
            }).pipe(Effect.provideContext(platform));
            return yield* Effect.tryPromise(() => renderPage(catalog.view, createElement(Shell), template));
        })
    );
    const app = new Hono();
    app.use(async (c, next) => {
        const url = new URL(c.req.url);
        const origin = c.req.header("origin");
        if (url.hostname !== "127.0.0.1" || (origin && url.origin !== origin))
            return c.text("Local demo only", 403);
        await next();
    });
    app.route("/api", cloud.api);
    app.get("/", async (c) => {
        c.header("Cache-Control", "no-store");
        return c.html(await Effect.runPromise(render, { signal: c.req.raw.signal }));
    });
    app.get("/offline.html", (c) => c.html(template));
    app.get("/offline.js", (c) => {
        c.header("Content-Type", "text/javascript");
        c.header("Cache-Control", "no-cache");
        return c.body(
            "const revision=" +
                JSON.stringify(revision) +
                ", assets=" +
                JSON.stringify(assets) +
                ";\n" +
                worker
        );
    });
    app.get("/dawn.svg", serveStatic({ root }));
    app.get("/assets/*", serveStatic({ root }));
    const server = serve(
        { fetch: app.fetch, hostname: "127.0.0.1", port: Number(process.env.PORT ?? 4317) },
        (address) => console.log("Daybreak http://127.0.0.1:" + address.port)
    );
    yield* Effect.addFinalizer(() =>
        Effect.promise(
            () =>
                new Promise<void>((resolve) => {
                    server.close(() => resolve());
                })
        )
    );
    return yield* Effect.never;
}).pipe(
    Effect.provide(nodePlatform({ dataDirectory: process.env.DAYBREAK_DATA ?? "./temp/daybreak" })),
    Effect.scoped
);

const stop = new AbortController();
process.once("SIGINT", () => stop.abort());
process.once("SIGTERM", () => stop.abort());
try {
    await Effect.runPromise(main, { signal: stop.signal });
} catch (error) {
    if (!stop.signal.aborted) throw error;
}
