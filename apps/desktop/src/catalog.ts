import { schema as s } from "@party-stack/ontology-spec";

const id = s.string();
const app = { id, title: s.string(), description: s.string(), release: s.string(), latest: s.string() };
const release = {
    id,
    app: id,
    version: s.integer(),
    sha256: s.string(),
    artifact: s.attachment(),
    assetIds: s.list(id),
};

const upload = { id, app: id, version: s.integer(), archive: s.attachment(), contract: s.string() };
export const assetId = (app: string, sha256: string) => app + ":" + sha256;

// Only the seed process can publish artifacts or upload samples.
export const catalog = s.ontology({
    id: "daybreak-catalog",
    objectTypes: {
        App: s.objectType({ primaryKey: "id", properties: app }),
        Upload: s.objectType({ primaryKey: "id", properties: upload }),
        Asset: s.objectType({ primaryKey: "id", properties: { id, content: s.attachment() } }),
        Release: s.objectType({ primaryKey: "id", properties: release }),
    },
    actionTypes: ({ createObject }) => ({
        register: s.actionType({ parameters: app, program: (args) => [createObject("App", args)] }),
        stage: s.actionType({ parameters: upload, program: (args) => [createObject("Upload", args)] }),
        publishWeb: s.actionType({ parameters: { id }, returnType: s.string() }),
        publish: s.actionType({ parameters: release, program: (args) => [createObject("Release", args)] }),
    }),
});
export const catalogExports = { objectTypes: ["App", "Release", "Asset"] } as const;
