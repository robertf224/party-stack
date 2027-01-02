import { resolve } from "node:path";
import { bundleModule } from "@party-stack/ontology/module/node";
import { packageWebApp } from "@party-stack/web-apps/archive";
import { Effect } from "effect";
import { makeCloud } from "./cloud";
import { guide, guideStyles } from "./guide";

export const publisher = await Effect.runPromise(bundleModule(resolve(import.meta.dirname, "publisher.ts")));
const original = new Blob([new Uint8Array(packageWebApp({ html: guide, styles: guideStyles }))]);
export const sampleCloud = (archives?: { guide?: Blob; journal?: Blob }) =>
    makeCloud(publisher, { guide: original, ...archives });
