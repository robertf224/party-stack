import { BackendError } from "@party-stack/ontology-backend";
import { httpClient } from "@party-stack/ontology/http";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { packageWebApp, unpackWebApp } from "@party-stack/web-apps/archive";
import { bundleWebApp } from "@party-stack/web-apps/build";
import { Effect, Layer } from "effect";
import { expect, test, vi } from "vite-plus/test";
import { partition, type Connect } from "./connections";
import { makeDesktop, type Desktop, handler } from "./desktop";
import { guide, guideStyles } from "./guide";
import { issues, tracks } from "./model";
import { sampleCloud } from "./sample";

const profile = { site: "sample", user: "reader" };
const memory = () => Platform.layer(MemoryRuntime.layer);
test("a group is an explicit choice of each allowed app within one account and deployment", () => {
    const key = (id: string, group = "", account = profile) => partition(account, { id, group });
    expect(key("documents")).not.toBe(key("issues"));
    expect(key("issues", "writers")).not.toBe(key("documents"));
    expect(key("issues", "writers")).toBe(key("documents", "writers"));
    expect(key("issues", "writers")).not.toBe(key("documents", "writers", { ...profile, user: "someone" }));
    expect(key("issues", "writers")).not.toBe(key("documents", "writers", { ...profile, site: "other" }));
    expect(() => key("music", "writers")).toThrow("Unapproved");
    expect(() => key("documents", "anything")).toThrow("Unapproved");
});

const wait = (d: Desktop, check: (s: ReturnType<Desktop["getSnapshot"]>) => void) =>
    vi.waitFor(
        () => {
            const s = d.getSnapshot();
            expect(s.error).toBeUndefined();
            check(s);
        },
        { timeout: 4500, interval: 15 }
    );
const setup = Effect.fnUntraced(function* (
    connection: {
        online: boolean;
        reads?: string[];
        hold?: Promise<void>;
        reject?: (id: string) => boolean;
        traffic?: { bytes: number; responses: number };
    } = {
        online: true,
    },
    opened?: Set<string>,
    archives?: Parameters<typeof sampleCloud>[0],
    user = profile.user
) {
    const cloud = yield* sampleCloud(archives);
    const platform = yield* Layer.build(memory());
    const connect: Connect = (name, opts) => {
        opened?.add(name);
        return Effect.flatMap(
            httpClient("https://example.test/" + name, {
                fetch: async (input, init) => {
                    if (!connection.online) throw new TypeError("Offline");
                    const response = await cloud.api.fetch(new Request(input, init));
                    const stats = connection.traffic;
                    if (!stats || name !== "catalog" || !response.body) return response;
                    stats.responses++;
                    return new Response(
                        response.body.pipeThrough(
                            new TransformStream({
                                transform(chunk, controller) {
                                    stats.bytes += chunk.byteLength;
                                    controller.enqueue(chunk);
                                },
                            })
                        ),
                        response
                    );
                },
            }),
            (client) =>
                client.ontology(undefined, opts).pipe(
                    Effect.map((endpoint) => {
                        const { backend } = endpoint;
                        const { attachments } = backend;
                        if (name !== "catalog" || !connection.reads || !attachments) return endpoint;
                        return {
                            ...endpoint,
                            backend: {
                                ...backend,
                                attachments: {
                                    ...attachments,
                                    read: (...args: Parameters<typeof attachments.read>) => {
                                        connection.reads!.push(args[0].id);
                                        if (connection.reject?.(args[0].id))
                                            return Effect.fail(
                                                new BackendError({
                                                    kind: "Forbidden",
                                                    retryable: false,
                                                    operation: "read",
                                                    message: "Package download denied.",
                                                })
                                            );
                                        const request = attachments.read(...args);
                                        const hold = connection.hold;
                                        return hold
                                            ? Effect.andThen(
                                                  Effect.promise(() => hold),
                                                  request
                                              )
                                            : request;
                                    },
                                },
                            },
                        };
                    })
                )
        );
    };
    return yield* makeDesktop({ ...profile, user }, connect).pipe(Effect.provideContext(platform));
});

test.each([false, true])(
    "overlapping apps share only by agreement and always retain independent pins (opted in %s)",
    (shared) =>
        Effect.gen(function* () {
            const desktop = yield* setup();
            yield* Effect.promise(async () => {
                await Promise.all([
                    desktop.install("issues", "issues@1", shared),
                    desktop.install("documents", "documents@1", shared),
                ]);
                await wait(desktop, ({ apps }) => {
                    expect(apps.issues?.error ?? apps.documents?.error).toBeUndefined();
                    expect(apps.issues?.current).toBeDefined();
                    expect(apps.documents?.current).toBeDefined();
                });
                const { apps } = desktop.getSnapshot();
                const docs = apps.documents!.current!;
                const team = apps.issues!.current!.data!;
                expect(team === docs.data).toBe(shared);
                expect(handler(desktop.getSnapshot(), { type: "Document", id: "notes" })).toBe(docs);
                expect((await team.query(issues, { readFrom: "local" })).length).toBe(4);
                expect((await docs.data!.query(issues, { readFrom: "local" })).length).toBe(shared ? 4 : 0);
                await desktop.uninstall("documents");
                await wait(desktop, (s) => expect(s.apps.documents).toBeUndefined());
                const pins = await Effect.runPromise(team.replica.demand.pins.list);
                expect(pins.map((p) => p.name).sort()).toEqual([
                    "daybreak/issues/documents",
                    "daybreak/issues/issues",
                ]);
            });
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);

test(
    "downloaded tracks add content demand and a failed revision never evicts the active one",
    () =>
        Effect.gen(function* () {
            const desktop = yield* setup();
            yield* Effect.promise(async () => {
                await desktop.install("music", "music@1");
                await wait(desktop, (s) => expect(s.apps.music?.current).toBeDefined());
                const player = desktop.getSnapshot().apps.music!.current!;
                const [track, other] = await player.data!.query(tracks, { readFrom: "local" });
                await desktop.download(track!.id);
                await wait(desktop, (s) => expect(s.audio.get(track!.id)).toBe("saved"));
                expect((await player.data!.attachments.blob(track!.audio)).size).toBeGreaterThan(500000);
                await desktop.download(other!.id);
                await wait(desktop, (s) => {
                    expect(s.audio.get(track!.id)).toBe("saved");
                    expect(s.audio.get(other!.id)).toBe("saved");
                });
                const pins = () =>
                    Effect.runPromise(player.data!.replica.demand.pins.list).then((records) =>
                        records.filter((p) => p.name.endsWith("audio"))
                    );
                await vi.waitFor(async () =>
                    expect((await pins()).map((p) => p.inputs)).toEqual([
                        { ids: [track!.id, other!.id].sort() },
                    ])
                );
                await desktop.remove(other!.id);
                await wait(desktop, (s) => expect([...s.audio]).toEqual([[track!.id, "saved"]]));
                await vi.waitFor(async () =>
                    expect((await pins()).map((p) => p.inputs)).toEqual([{ ids: [track!.id] }])
                );
                await desktop.download("missing");
                await wait(desktop, (s) => expect(s.audio.get("missing")).toBe("failed"));
                await desktop.remove("missing");
                await desktop.request("music", "issues@2");
                await wait(desktop, (s) => expect(s.apps.music?.error).toBeDefined());
                expect(desktop.getSnapshot().apps.music?.current?.manifest.version).toBe(1);
                await desktop.request("music", "music@2");
                await wait(desktop, (s) => expect(s.apps.music?.current?.manifest.version).toBe(2));
                expect(desktop.getSnapshot().apps.music?.current?.data).toBe(player.data);
                await desktop.remove(track!.id);
                await wait(desktop, (s) => expect(s.audio.size).toBe(0));
                expect(await pins()).toEqual([]);
            });
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);

test(
    "a stalled release retains its active package without blocking another app's install",
    () =>
        Effect.gen(function* () {
            const reads: string[] = [];
            const connection = { online: true, reads, hold: undefined as Promise<void> | undefined };
            const desktop = yield* setup(connection);
            yield* Effect.promise(async () => {
                await desktop.install("music", "music@1");
                await wait(desktop, ({ apps }) => expect(apps.music?.current?.manifest.version).toBe(1));
                const download = Promise.withResolvers<void>();
                reads.length = 0;
                connection.hold = download.promise;
                try {
                    await desktop.request("music", "music@2");
                    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
                    // Only the already-started update is stalled. A separate app
                    // must be able to verify and activate before that read returns.
                    connection.hold = undefined;
                    await desktop.install("documents", "documents@1");
                    await wait(desktop, ({ apps }) => {
                        expect(apps.documents?.current?.manifest.version).toBe(1);
                        expect(apps.music?.current?.manifest.version).toBe(1);
                    });
                } finally {
                    download.resolve();
                }
                await wait(desktop, ({ apps }) => expect(apps.music?.current?.manifest.version).toBe(2));
            });
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);

test(
    "a failed package can roll back without releasing the active graph or delaying a different app",
    () =>
        Effect.gen(function* () {
            let denied: string | undefined;
            let block = false;
            const desktop = yield* setup({
                online: true,
                reads: [],
                reject: (id) => {
                    if (block) denied ??= id;
                    return denied === id;
                },
            });
            const records = desktop.catalog.replica.demand.pins.list.pipe(
                Effect.map((pins) => pins.filter((pin) => pin.name === "daybreak/releases"))
            );
            const installed = () => Effect.runPromise(records);
            yield* Effect.promise(async () => {
                await desktop.install("music", "music@1");
                await wait(desktop, ({ apps }) => expect(apps.music?.current?.manifest.version).toBe(1));
                const [original] = await installed();
                expect(original?.inputs).toEqual({ id: "music@1" });
                block = true;
                await desktop.request("music", "music@2");
                await wait(desktop, ({ apps }) => {
                    expect(apps.music?.error).toBe("Package download denied.");
                    expect(apps.music?.current?.manifest.version).toBe(1);
                });
                expect(await installed()).toContainEqual(original);
                await desktop.install("documents", "documents@1");
                await wait(desktop, ({ apps }) => {
                    expect(apps.documents?.current?.manifest.version).toBe(1);
                    expect(apps.documents?.error).toBeUndefined();
                });
                await desktop.request("music", "music@1");
                await wait(desktop, ({ apps }) => {
                    expect(apps.music?.installation.desired).toBe("music@1");
                    expect(apps.music?.current?.manifest.version).toBe(1);
                    expect(apps.music?.error).toBeUndefined();
                });
                expect(await installed()).toContainEqual(original);
                expect(await installed()).toHaveLength(2);
                await desktop.uninstall("music");
                await vi.waitFor(async () =>
                    expect((await installed()).map((record) => record.inputs)).toEqual([
                        { id: "documents@1" },
                    ])
                );
            });
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);

test(
    "only the final owner of a replica with pending edits must stay installed",
    () =>
        Effect.gen(function* () {
            const connection = { online: true };
            const desktop = yield* setup(connection);
            yield* Effect.promise(async () => {
                await desktop.install("issues", "issues@1", true);
                await desktop.install("documents", "documents@1", true);
                await wait(desktop, (s) => {
                    expect(s.apps.issues?.current).toBeDefined();
                    expect(s.apps.documents?.current).toBeDefined();
                });
                const files = desktop.getSnapshot().apps.documents!.current!.data!;
                connection.online = false;
                await files.actions.edit.enqueue({ id: "notes", body: "Unsent edits" });
                await desktop.uninstall("documents");
                await wait(desktop, (s) => expect(s.apps.documents).toBeUndefined());
                await expect(desktop.uninstall("issues")).rejects.toThrow("pending edits");
                await expect(desktop.request("issues", "")).rejects.toThrow("release");
                expect(desktop.getSnapshot().apps.issues?.current?.data).toBe(files);
                expect(await Effect.runPromise(files.replica.outbox.entries)).toHaveLength(1);
            });
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    15000
);

test(
    "a self-contained web app never acquires workspace credentials or data",
    () =>
        Effect.gen(function* () {
            const opened = new Set<string>();
            const desktop = yield* setup({ online: true }, opened);
            yield* Effect.promise(async () => {
                await desktop.install("guide", "guide@1");
                await wait(desktop, ({ apps }) =>
                    expect(apps.guide?.current?.manifest.main.kind).toBe("web")
                );
                expect(desktop.getSnapshot().apps.guide?.current?.data).toBeUndefined();
                await desktop.uninstall("guide");
                await wait(desktop, ({ apps }) => expect(apps.guide).toBeUndefined());
                expect([...opened]).toEqual(["catalog"]);
            });
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    10000
);

test(
    "the interactive release prepares its own managed view before replacing the standalone guide",
    () =>
        Effect.gen(function* () {
            const opened = new Set<string>();
            const reads: string[] = [];
            const desktop = yield* setup(
                { online: true, reads },
                opened,
                {
                    journal: new Blob([
                        new Uint8Array(
                            packageWebApp({ html: guide, styles: guideStyles, script: " ".repeat(1680123) })
                        ),
                    ]),
                },
                "visitor"
            );
            yield* Effect.promise(async () => {
                await desktop.install("guide", "guide@1");
                await wait(desktop, ({ apps }) => expect(apps.guide?.current?.manifest.version).toBe(1));
                // A manifest, HTML and a stylesheet. The new JS changes the
                // document but both revisions reference the same stylesheet.
                expect(new Set(reads).size).toBe(3);
                await desktop.request("guide", "guide@2");
                await wait(desktop, ({ apps }) => {
                    expect(apps.guide?.error).toBeUndefined();
                    expect(apps.guide?.current?.manifest.version).toBe(2);
                });
            });
            // Two parts for the large script, with one new manifest and HTML.
            expect(reads).toHaveLength(7);
            expect(new Set(reads).size).toBe(7);
            const app = desktop.getSnapshot().apps.guide?.current;
            if (!app || app.data || !app.open) throw new Error("Expected an app binding");
            const guest = yield* app.open;
            expect(guest.backend.speculative).toBeDefined();
            expect(guest.ir.objectTypes.map((o) => o.name)).toEqual(["Observation"]);
            expect([...opened]).toEqual(["catalog", "journal"]);
        }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise),
    12000
);

test("the replica updates a large installed script by fetching only its changed parts", async () => {
    const bytes = await bundleWebApp({
        entry: "src/journalApp.ts",
        html: guide,
        styles: guideStyles,
        format: "zip",
    });
    const original = new Blob([new Uint8Array(bytes)]);
    const files = await unpackWebApp(original);
    const read = (name: string) => files.find((f) => f.path === name)!.body.text();
    const previous = await read("app.js");
    const script = previous.replace("What can you hear?", "What did you hear this morning?");
    expect(script !== previous).toBe(true);
    const journal = new Blob([
        new Uint8Array(packageWebApp({ html: guide, styles: await read("app.css"), script })),
    ]);
    await Effect.gen(function* () {
        const traffic = { responses: 0, bytes: 0 };
        const reads: string[] = [];
        const connection = { online: true, traffic, reads, hold: undefined as Promise<void> | undefined };
        const desktop = yield* setup(connection, undefined, { guide: original, journal }, "visitor");
        yield* Effect.promise(async () => {
            await desktop.install("guide", "guide@1");
            await wait(desktop, ({ apps }) => expect(apps.guide?.current?.manifest.version).toBe(1));
            const install = { ...traffic, reads: reads.length };
            traffic.bytes = 0;
            traffic.responses = 0;
            reads.length = 0;
            const waitForDownload = Promise.withResolvers<void>();
            connection.hold = waitForDownload.promise;
            try {
                await desktop.request("guide", "guide@2");
                await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
                const prior = desktop.getSnapshot().apps.guide!.current!.manifest;
                expect(prior.version).toBe(1);
                expect(prior.main.kind === "web" && prior.main.html.includes("What can you hear?")).toBe(
                    true
                );
            } finally {
                connection.hold = undefined;
                waitForDownload.resolve();
            }
            await wait(desktop, ({ apps }) => expect(apps.guide?.current?.manifest.version).toBe(2));
            const main = desktop.getSnapshot().apps.guide!.current!.manifest.main;
            expect(main.kind === "web" && main.html.includes("What did you hear this morning?")).toBe(true);
            expect(traffic.responses).toBeLessThan(install.responses);
            // Updated manifest plus a changed suffix. No unchanged assets.
            expect(reads).toHaveLength(2);
            expect(traffic.bytes).toBeLessThan(install.bytes / 2);
        });
    }).pipe(Effect.provide(memory()), Effect.scoped, Effect.runPromise);
}, 20000);
