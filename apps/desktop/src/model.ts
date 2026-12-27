import { definePin } from "@party-stack/ontology";
import { schema as s, type ObjectOf } from "@party-stack/ontology-spec";
import { createOntology, deleteObject, updateObject } from "@party-stack/ontology-spec/program";
import { and, ensureContent, eq, exists, queryBuilder } from "@party-stack/ontology-spec/query";
import { context, eq as equal, literal, field, selectField, sub } from "@party-stack/ontology-spec/query/ir";

const id = s.string();
const app = { id, title: s.string(), description: s.string(), release: s.string(), latest: s.string() };
const release = { id, app: id, version: s.integer(), sha256: s.string(), artifact: s.attachment() };

// Only the seed process can publish artifacts or upload samples.
export const catalog = s.ontology({
    id: "daybreak-catalog",
    objectTypes: {
        App: s.objectType({ primaryKey: "id", properties: app }),
        Release: s.objectType({ primaryKey: "id", properties: release }),
    },
    actionTypes: ({ createObject }) => ({
        register: s.actionType({ parameters: app, program: (args) => [createObject("App", args)] }),
        publish: s.actionType({ parameters: release, program: (args) => [createObject("Release", args)] }),
    }),
});
export const catalogExports = { objectTypes: ["App", "Release"] } as const;

const message = { id, text: s.string(), time: s.integer() };
export const discussion = s.ontology({
    id: "discussion",
    objectTypes: { Message: s.objectType({ primaryKey: "id", properties: message }) },
    actionTypes: ({ createObject }) => ({
        post: s.actionType({ parameters: message, program: (args) => [createObject("Message", args)] }),
    }),
});
const issue = { id, title: s.string(), documentId: id, done: s.boolean(), label: s.string() };
const doc = { id, title: s.string(), body: s.string() };
const track = { id, title: s.string(), place: s.string(), audio: s.attachment() };
const readable = (name: string, properties: Record<string, unknown>) =>
    sub(name, {
        from: { source: { objectType: name }, binding: "row" },
        select: Object.keys(properties).map((key) => selectField(key, field("row", key))),
    });
const documentFields = { ...doc, discussion: s.ontologyReference(discussion) };
export const workspace = s.ontology({
    context: { type: s.struct({ user: s.string() }) },
    // A schema projection removes executable programs. Publish only the
    // visitor's permitted actions, including their portable predictions.
    policy: {
        objects: {
            select: [
                readable("Issue", issue),
                readable("Document", documentFields),
                readable("Track", track),
            ],
        },
        actions: [
            ...["newIssue", "setDone", "newDocument", "edit"].map((actionType) => ({
                actionType,
                check: literal(true),
            })),
            { actionType: "record", check: equal(context("user"), literal("publisher")) },
        ],
    },
    id: "daybreak-workspace",
    objectTypes: {
        Issue: s.objectType({ primaryKey: "id", properties: issue }),
        Document: s.objectType({
            primaryKey: "id",
            properties: documentFields,
        }),
        Track: s.objectType({ primaryKey: "id", properties: track }),
    },
    actionTypes: ({ createObject, ...types }) => ({
        newIssue: s.actionType({ parameters: issue, program: (args) => [createObject("Issue", args)] }),
        setDone: s.actionType({
            parameters: { id: types.objectReference("Issue"), done: s.boolean() },
            program: ({ id, done }) => [updateObject(id, { done })],
        }),
        newDocument: s.actionType({
            parameters: doc,
            program: (args) => [
                createObject("Document", { ...args, discussion: createOntology(discussion) }),
            ],
        }),
        edit: s.actionType({
            parameters: { id: types.objectReference("Document"), body: s.string() },
            program: ({ id, body }) => [updateObject(id, { body })],
        }),
        record: s.actionType({ parameters: track, program: (args) => [createObject("Track", args)] }),
    }),
});
// The device owns these choices. The user's requested revision may be newer
// than the last one that both installed successfully and passed verification.
const install = { id, active: id, desired: id, group: s.string() };
const download = { id, app: id, track: id };
export const device = s.ontology({
    id: "daybreak-device",
    objectTypes: {
        Installation: s.objectType({ primaryKey: "id", properties: install }),
        Download: s.objectType({ primaryKey: "id", properties: download }),
    },
    actionTypes: ({ createObject, ...types }) => ({
        install: s.actionType({
            parameters: { id, desired: id, group: s.string() },
            program: (args) => [createObject("Installation", { ...args, active: "" })],
        }),
        request: s.actionType({
            parameters: { id: types.objectReference("Installation"), desired: id },
            program: ({ id, desired }) => [updateObject(id, { desired })],
        }),
        activate: s.actionType({
            parameters: { id: types.objectReference("Installation"), active: id },
            program: ({ id, active }) => [updateObject(id, { active })],
        }),
        uninstall: s.actionType({
            parameters: { id: types.objectReference("Installation") },
            program: ({ id }) => [deleteObject(id)],
        }),
        download: s.actionType({ parameters: download, program: (args) => [createObject("Download", args)] }),
        remove: s.actionType({
            parameters: { id: types.objectReference("Download") },
            program: ({ id }) => [deleteObject(id)],
        }),
    }),
});

export type Catalog = typeof catalog.Type;
export type Workspace = typeof workspace.Type;
export type Device = typeof device.Type;
export type Installation = ObjectOf<Device, "Installation">;
export type App = ObjectOf<Catalog, "App">;
export type Track = ObjectOf<Workspace, "Track">;
export type Document = ObjectOf<Workspace, "Document">;
export type Issue = ObjectOf<Workspace, "Issue">;
export type Release = ObjectOf<Catalog, "Release">;

const directory = queryBuilder<Catalog>();
const local = queryBuilder<Device>();
const data = queryBuilder<Workspace>();
export const apps = directory.from({ app: "App" });
export const releases = directory.from({ release: "Release" });
export const installations = local.from({ installation: "Installation" });
export const downloads = local.from({ download: "Download" });
export const issues = data.from({ issue: "Issue" });
export const documents = data.from({ document: "Document" });
export const tracks = data.from({ track: "Track" });
export const messages = queryBuilder<typeof discussion.Type>().from({ message: "Message" });
const args = { inputs: { id } };
export const releaseById = directory(args)
    .from({ r: "Release" })
    .where(({ r, $inputs }) => eq(r.id, $inputs.id));
export const documentById = data(args)
    .from({ d: "Document" })
    .where(({ d, $inputs }) => eq(d.id, $inputs.id))
    .select(({ d }) => ({ title: d.title, body: d.body }));
// App data and device choices have different authorities. Keep their
// relationship in the query, including which bytes to keep offline.
const deviceChoices = queryBuilder<Device>("device").from({ choice: "Download" });
export const savedAudio = tracks
    .where(({ track }) =>
        exists(deviceChoices.where(({ choice }) => and(eq(choice.app, "music"), eq(choice.track, track.id))))
    )
    .select(({ track }) => ({ audio: ensureContent(track.audio) }));

export const libraryPin = definePin("catalog", { query: apps });
export const installedPin = definePin("installed", {
    query: releaseById.select(({ r }) => ({ artifact: ensureContent(r.artifact) })),
});
