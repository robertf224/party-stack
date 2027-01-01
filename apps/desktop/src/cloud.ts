import { readObjects } from "@party-stack/ontology-backend";
import { objectSubset } from "@party-stack/ontology-backend/subset";
import { makeHost, type BoundOntology } from "@party-stack/ontology-host";
import { makeOntologyServer } from "@party-stack/ontology-server";
import { makeOntologyHttpHandler } from "@party-stack/ontology-server/rpc/http";
import { implementation, build, provide } from "@party-stack/ontology/module";
import { Effect } from "effect";
import { Hono } from "hono";
import { articleView, digest, webApp, type Package } from "./artifact";
import { guide } from "./guide";
import { journal } from "./journal";
import { catalog, catalogExports, discussion, workspace } from "./model";
import { ambience } from "./samples";
import { article as preview, reading } from "./surface";

const bundles = [
    {
        title: "Issues",
        description: "Track work and open linked documents.",
        app: "issues",
        main: [{ runtime: "daybreak.board/1" }],
        open: ["Issue"],
        pins: ["issues", "documents"],
        groups: ["writers"],
        views: {},
        accent: "cobalt",
    },
    {
        title: "Documents",
        description: "Write together with a discussion in every document.",
        app: "documents",
        main: [{ runtime: "daybreak.library/1" }],
        open: ["Document"],
        pins: ["documents"],
        groups: ["writers"],
        views: { preview: [articleView(preview)] },
        accent: "orange",
    },
    {
        title: "Music",
        description: "A pocket player for offline soundscapes.",
        app: "music",
        main: [{ runtime: "daybreak.player/1" }],
        open: ["Track"],
        pins: ["tracks"],
        groups: [],
        views: {},
        accent: "fern",
    },
    {
        title: "Field Guide",
        description: "Listen to the world waking up around you.",
        app: "guide",
        main: [webApp(guide)],
        open: [],
        groups: [],
        pins: [],
        views: {},
        accent: "violet",
    },
] as const satisfies readonly (Omit<Package, "version"> & { title: string; description: string })[];

const article = [
    [
        "shelter",
        "Building the listening room",
        "The listening room is a small place to slow down.\n\nKeep the player running when another window opens. Save individual tracks for the train ride home. A saved track should play even after a restart.",
    ],
    [
        "morning",
        "First light",
        "Meet by the west entrance at 06:15. Bring a notebook and headphones.\n\nWe want three recordings for the winter collection. Capture the arrival of the first train, rain on the glass roof and the trees along the ridge.",
    ],
    [
        "notes",
        "Release checklist",
        "Open each app online, then disconnect and restart. Make sure the last working version still opens.\n\nEdit an issue on the train and check that it syncs when you get home.",
    ],
] as const;
const tasks = [
    ["Record the station at sunrise", "morning", "Field trip"],
    ["Make the player work offline", "shelter", "Design"],
    ["Review the release checklist", "notes", "Release"],
    ["Sketch the listening room", "shelter", "Design"],
] as const;
const tracks = [
    ["Breakwater", "North beach"],
    ["Rain on glass", "Station hall"],
    ["Under the pines", "West ridge"],
] as const;

// Seed through the same actions as a publisher. Never reset user edits on restart.
const seed = Effect.fn("Desktop.seed")(function* (
    directory: BoundOntology,
    data: BoundOntology,
    guideApp?: string
) {
    const keys = Effect.fnUntraced(function* (view: BoundOntology, type: string) {
        return new Set((yield* readObjects(view.backend, objectSubset(type))).rows.map((row) => row.key));
    });
    const apps = yield* keys(directory, "App");
    const releases = yield* keys(directory, "Release");
    for (const { title, description, ...manifest } of bundles) {
        const app = manifest.app;
        for (const version of [1, 2]) {
            const id = app + "@" + version;
            if (releases.has(id)) continue;
            const artifact: Package = {
                ...manifest,
                version,
                ...(app === "guide" &&
                    version === 2 &&
                    guideApp && {
                        main: [
                            { runtime: "web/2", payload: { html: guideApp, contract: journal.id } },
                            webApp(guide),
                        ],
                    }),
                ...(version === 2 && { accent: "violet" }),
                ...(version === 2 &&
                    app === "documents" && {
                        views: {
                            preview: [articleView(preview)],
                            reader: [
                                {
                                    runtime: "daybreak.ios.reader/1",
                                    payload: {
                                        symbol: "sunrise.fill",
                                        label: "FIELD NOTES",
                                        article: reading,
                                    },
                                },
                                articleView(reading),
                            ],
                        },
                    }),
            };
            const blob = new Blob([JSON.stringify(artifact)], { type: "application/json" });
            const sha256 = yield* Effect.promise(async () => digest(await blob.arrayBuffer()));
            const handle = { id: "package-" + id };
            yield* directory.backend.applyAction({
                id: "publish-" + id,
                name: "publish",
                parameters: { id, app, version, sha256, artifact: handle },
                attachmentUploads: [{ attachment: handle, blob }],
            });
        }
        if (!apps.has(app))
            yield* directory.backend.applyAction({
                id: "app-" + app,
                name: "register",
                parameters: { id: app, title, description, release: app + "@1", latest: app + "@2" },
            });
    }
    const docs = yield* keys(data, "Document");
    for (const [id, title, body] of article)
        if (!docs.has(id))
            yield* data.backend.applyAction({
                name: "newDocument",
                id: "doc-" + id,
                parameters: { id, title, body },
            });
    const issues = yield* keys(data, "Issue");
    for (const [index, [title, documentId, label]] of tasks.entries()) {
        const id = "DB-" + (104 - index);
        if (!issues.has(id))
            yield* data.backend.applyAction({
                name: "newIssue",
                id,
                parameters: { id, title, documentId, label, done: index === 3 },
            });
    }
    const sounds = yield* keys(data, "Track");
    for (const [index, [title, place]] of tracks.entries()) {
        const id = "field-" + index;
        if (sounds.has(id)) continue;
        const audio = { id: "audio-" + index };
        yield* data.backend.applyAction({
            name: "record",
            id,
            parameters: { id, title, place, audio },
            attachmentUploads: [{ attachment: audio, blob: ambience(index) }],
        });
    }
});

export const makeCloud = Effect.fn("Desktop.cloud")(function* (guideApp?: string) {
    const host = yield* makeHost();
    yield* host.deploy("store", build(implementation(catalog)));
    yield* host.deploy(
        "workspace",
        build(
            provide(implementation(workspace), {
                discussion: implementation(discussion),
            })
        )
    );
    yield* host.deploy("journal", build(implementation(journal)));
    const logs = yield* host.bind("journal", journal);
    const store = yield* host.bind("store", catalog);
    const work = yield* host.bind("workspace", workspace);
    yield* Effect.scoped(
        Effect.gen(function* () {
            yield* seed(yield* store.get({}), yield* work.get({ user: "publisher" }), guideApp);
        })
    );
    // A local, single-user demo. Neither RPC route accepts a caller-supplied
    // principal or exposes the private publishing actions.
    const directory = yield* makeOntologyServer({
        bind: () => Effect.flatMap(store.get({}), (view) => view.projected(catalogExports)),
    });
    const team = yield* makeOntologyServer({
        bind: () => work.get({ user: "visitor" }),
    });
    const catalogHttp = yield* makeOntologyHttpHandler(directory);
    const teamHttp = yield* makeOntologyHttpHandler(team);
    const logHttp = yield* makeOntologyHttpHandler(
        yield* makeOntologyServer({ bind: () => logs.get({ user: "visitor" }), enableRealtime: true })
    );
    const api = new Hono()
        .all("/journal", (c) => logHttp(c.req.raw))
        .all("/catalog", (c) => catalogHttp(c.req.raw))
        .all("/workspace", (c) => teamHttp(c.req.raw));
    return { api, directory, team };
});
