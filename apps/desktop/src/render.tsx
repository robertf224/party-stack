import { renderToReadableStream } from "react-dom/server";
import { Page, encodePage, page } from "./page";
import type { OntologyDefinition, OntologyReplica } from "@party-stack/ontology";
import type { ReactNode } from "react";

export async function renderPage<O extends OntologyDefinition>(
    view: OntologyReplica<O>,
    tree: ReactNode,
    template: string
) {
    const data = page(view);
    const stream = await renderToReadableStream(<Page value={data}>{tree}</Page>);
    await stream.allReady;
    const rendered = await new Response(stream).text();
    return template.replace(
        '<div id="root"></div>',
        () =>
            '<div id="root">' +
            rendered +
            '</div><script id="page" type="application/json">' +
            encodePage(data.dehydrate()) +
            "</script>"
    );
}
