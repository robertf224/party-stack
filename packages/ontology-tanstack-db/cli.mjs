#!/usr/bin/env node
// Setup and check also work from an unpacked tarball before dependencies
// are installed. Only code generation needs the ontology libraries.
if (["setup", "check"].includes(process.argv[2])) {
    const { configurePatches } = await import("./lib/setup-patches.mjs");
    configurePatches("ontology-tanstack-db", [
        {
            name: "@tanstack/db",
            version: "1.0.0-rc.1.8",
            checks: {
                "dist/esm/query/compiler/order-by.js": /supportsOrderedWindow/,
                "dist/cjs/query/compiler/order-by.cjs": /supportsOrderedWindow/,
            },
        },
        {
            name: "@tanstack/react-db",
            version: "1.0.0-rc.1.8",
            optional: true,
            checks: {
                "dist/esm/useLiveQuery.js": /startSync:\s*!forSuspense\s*[,}]/,
                "dist/cjs/useLiveQuery.cjs": /startSync:\s*!forSuspense\s*[,}]/,
                "dist/esm/useLiveSuspenseQuery.js": (source) =>
                    source.includes("status === `cleaned-up`") && !source.includes("setTimeout(release, 0)"),
            },
        },
    ]);
} else {
    await import("./lib/generateCli.js");
}
