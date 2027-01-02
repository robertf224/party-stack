import { schema as s } from "@party-stack/ontology-spec";
import { gte, matches } from "@party-stack/ontology-spec/expression";

const id = s.string();
const slug = "[a-z][a-z0-9-]{0,63}";
export const releaseIdPattern = new RegExp("^" + slug + "@[1-9][0-9]*$");
const appId = s.string({
    checks: [
        {
            code: "invalidAppId",
            message: "Use up to 64 lowercase letters, digits or hyphens, starting with a letter.",
            test: (value) => matches(value, "^" + slug + "$"),
        },
    ],
});
const version = s.integer({
    checks: [{ code: "invalidVersion", message: "Versions start at 1.", test: (value) => gte(value, 1) }],
});
const releaseId = s.string({
    checks: [
        {
            code: "invalidReleaseId",
            message: "Use the app ID followed by @ and its version.",
            test: (value) => matches(value, releaseIdPattern.source),
        },
    ],
});
const app = { id: appId, title: s.string(), description: s.string(), release: releaseId, latest: releaseId };
const release = {
    id: releaseId,
    app: appId,
    version,
    sha256: s.string({
        checks: [
            {
                code: "invalidDigest",
                message: "Use a lowercase hexadecimal SHA-256 digest.",
                test: (value) => matches(value, "^[a-f0-9]{64}$"),
            },
        ],
    }),
    artifact: s.attachment(),
    assetIds: s.list(id),
};

const upload = { id, app: appId, version, archive: s.attachment(), contract: s.string() };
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
