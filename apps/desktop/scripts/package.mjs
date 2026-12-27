import { mkdir, writeFile } from "node:fs/promises";
import { bundleWebApp } from "@party-stack/web-apps/build";
import { guide } from "../src/guide.ts";
const html = await bundleWebApp({ entry: "src/journalApp.ts", html: guide });
await mkdir("dist/packages", { recursive: true });
await writeFile("dist/packages/field-guide.html", html);
