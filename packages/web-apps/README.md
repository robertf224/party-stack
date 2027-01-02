# @party-stack/web-apps

Give a downloaded, self-contained web app one ontology replica. The shell chooses an authenticated view and owns the durable replica. Each frame gets a fresh memory replica over a dedicated MessagePort. Closing the frame releases its subscriptions. The parent can keep syncing edits that reached its outbox.

Install `esbuild` in the build project to use the optional `/build` entry point.

```ts
import { bundleWebApp } from "@party-stack/web-apps/build";

const html = await bundleWebApp({ entry: "./journal.ts" });
```

Build only trusted sources. The entry can import CSS, images and fonts. The output includes a root element by default. Pass `html` to supply a template.

## Distribute a ZIP

```ts
import { unpackWebApp } from "@party-stack/web-apps/archive";
import { webAppDocument } from "@party-stack/web-apps/release";

const zip = await bundleWebApp({ entry: "./journal.ts", format: "zip" });
const files = await unpackWebApp(new Blob([new Uint8Array(zip)]));
const html = await webAppDocument(files, async (file) => file.body);
```

The build produces `index.html` and `app.js`, plus `app.css` when needed.
The offline reader expects those paths and the relative links generated
by the build. It verifies file sizes and SHA-256 hashes, then reconstructs
one document for `mountWebApp`. Authenticate the manifest separately.

`unpackWebApp` accepts single-disk ZIP32 with stored or deflated entries.
It rejects descriptors, archive comments, unsafe paths and duplicate names,
and caps expansion at 256 files and 16 MiB total. The catalog can store
files as ordinary attachments and retain the original archive privately.
See [Daybreak's publication action](../../apps/desktop/src/publisher.ts).

For an HTTP route, look up the request path in an authorized manifest, then
call `serveWebFile(request, file, read)` from `/release`. The reader returns
a `Blob`. Matching validators and `HEAD` skip it. Only use
`{ publicImmutable: true }` at a versioned URL open to everyone. The response
allows public caching and cross-origin subresource loads. A directly served
page runs in a sandbox and gets no shell RPC connection.

## Inside the app

```ts
import { connect } from "@party-stack/web-apps";
import { journal, observations } from "./model";

const app = await connect<typeof journal.Type>({ ir: journal });
const list = app.ontology.liveQuery(observations);
const unsubscribe = list.subscribe(() => render(list.getSnapshot()));
render(list.getSnapshot());
app.ready();

// When disposing the app
unsubscribe();
await app.cleanup();
```

Use the regular SDK for reads, live queries and actions. For offline writes enqueue the action and wait for the parent to accept it before saying it is saved on this device. Wait for the authoritative outcome before saying it is synced. Use `initialPath`, `onNavigate`, `navigate` and `setTitle` to integrate with shell navigation.

## In the shell

```ts
import { mountWebApp } from "@party-stack/web-apps/shell";

const mount = mountWebApp({
    container,
    html: verifiedPackage.html,
    title: "Journal",
    open: download.view,
});
const stop = mount.devtools.subscribe(() => renderInspector(mount.devtools.getSnapshot()));

// On unmount, logout or loss of access
stop();
await mount.dispose();
```

Here `download` comes from `makeReplicaHost(...).get("journal")`. Keep its scope open while the app is mounted. A verified static contract, an upstream replica identity and a matching account are required. A shell can also pass an Effect that opens an authorized host binding. Restrict the binding to exactly the contract the app may read and change. Local profile, account and app group selection belong to the shell.

The shell creates a sandboxed, opaque-origin frame and admits one invitation from that frame. The frame transfers two fresh ports to the shell. One carries the standard ontology protocol and the other carries lifecycle and navigation. Guests cannot select another route, follow a reference or administer the shell’s replica. The inspector reports operation counts, denials, startup latency and lifecycle only.

Verify the package digest against a trusted publisher before mounting. An app can read, retain or disclose data it receives. The sandbox and content policy limit access to the containing page and external resources. They do not guarantee confidentiality against malicious app code or prevent every navigation. Never pass credentials in the HTML or rely on guest-provided identity. See the Field Guide example in `apps/desktop` and its cold offline browser test.
