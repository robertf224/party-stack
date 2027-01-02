import { mkdir, writeFile } from "node:fs/promises";
import { encodeRelease } from "@party-stack/ontology/module";
import { bundleModule } from "@party-stack/ontology/module/node";
import { packageWebApp } from "@party-stack/web-apps/archive";
import { bundleWebApp } from "@party-stack/web-apps/build";
import { Effect } from "effect";
import { guide, guideStyles } from "../src/guide.ts";
const publisher = await Effect.runPromise(bundleModule("src/publisher.ts"));
const zip = await bundleWebApp({
    entry: "src/journalApp.ts",
    html: guide,
    styles: guideStyles,
    format: "zip",
});
await mkdir("dist/packages", { recursive: true });
await writeFile("dist/packages/catalog.json", encodeRelease(publisher));
await writeFile("dist/packages/field-guide.zip", packageWebApp({ html: guide, styles: guideStyles }));
await writeFile("dist/packages/journal.zip", zip);
