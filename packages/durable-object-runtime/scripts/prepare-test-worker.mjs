import { mkdir, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connectModule } from "@party-stack/connect/server";
import { owned, isolated } from "@party-stack/ontology-spec";
import { eq, user, literal } from "@party-stack/ontology-spec/query/ir";
import { build as packageGraph, encodeGraph } from "@party-stack/ontology-storage/module";
import { bundleDeployment } from "@party-stack/ontology/module/node";
import { build } from "alchemy/Bundle/Bundle";
import { Effect } from "effect";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await mkdir(resolve(packageRoot, "temp"), { recursive: true });
const upstream = connectModule({
    serviceUser: "issuer",
    manage: eq(user(), literal("operator")),
    use: literal(true),
    instances: [
        {
            id: "org",
            service: "foundry",
            title: "Example",
            instanceUrl: "https://stack.example",
            apiKey: { identity: { path: "/identity" } },
            webSocketAuthentication: "bearer-subprotocol",
        },
    ],
    egress: {
        api: {
            objectType: "ApiKeyConnection",
            serviceInstance: "org",
            pathPrefix: "/api",
            methods: ["GET", "POST"],
            webSocket: true,
        },
    },
});

const serialized = encodeGraph(packageGraph(owned(upstream.connections, { storage: isolated("account") })));
await writeFile(
    resolve(packageRoot, "temp/upstream.graph.js"),
    "export default " + JSON.stringify(serialized) + ";\n"
);
const builtins = new Set(builtinModules);
// Alchemy's normal runtime compiler removes its deployment-only dependency graph.
// Vitest's unbundled module runner otherwise tries to execute that graph in workerd.
const result = await Effect.runPromise(
    build(
        {
            cwd: packageRoot,
            input: "test/worker.ts",
            platform: "browser",
            resolve: { conditionNames: ["workerd", "worker", "browser", "default"] },
            external: (id) =>
                id.startsWith("cloudflare:") ||
                id.startsWith("node:") ||
                builtins.has(id) ||
                id.startsWith("@effect/platform-node/") ||
                id.startsWith("@effect/platform-bun/"),
        },
        { format: "esm", codeSplitting: false }
    )
);
for (const file of result.files) {
    await writeFile(resolve(packageRoot, "temp", file.path), file.content);
}

// (module (func (export "add") (param i32 i32) (result i32)
//   local.get 0 local.get 1 i32.add))
await writeFile(
    resolve(packageRoot, "temp/sum.wasm"),
    Buffer.from("0061736d0100000001070160027f7f017f030201000707010361646400000a09010700200020016a0b", "hex")
);
for (const [entry, name] of [
    ["isolatedFixture", "isolated"],
    ["isolatedDirectory", "directory"],
]) {
    const graph = await Effect.runPromise(bundleDeployment(resolve(packageRoot, "test/" + entry + ".ts")));
    if (!("nodes" in graph)) throw new Error("Expected a deployment graph.");
    await writeFile(resolve(packageRoot, "temp/" + name + ".graph"), encodeGraph(graph));
}

// Only the build machine imports the application. The Worker sees its release.
const account = connectModule({
    serviceUser: "issuer",
    manage: eq(user(), literal("operator")),
    use: literal(true),
    instances: [
        {
            id: "login",
            service: "login",
            title: "Directory",
            instanceUrl: "https://id.example",
            oauth: { authorize: "/authorize", token: "/token", identity: { path: "/me" } },
        },
    ],
    applications: [
        {
            id: "portal",
            title: "Portal",
            clientId: "public",
            serviceInstance: "login",
            flow: "authorization-code",
            redirectUrl: "https://portal.example/callback",
        },
    ],
    egress: {
        userProfile: { objectType: "OAuthConnection", serviceInstance: "login", pathPrefix: "/profile" },
    },
});
await writeFile(resolve(packageRoot, "temp/account.graph"), encodeGraph(packageGraph(account.connections)));
