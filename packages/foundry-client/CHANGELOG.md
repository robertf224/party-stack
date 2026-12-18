# @party-stack/foundry-client

## 0.4.2

### Patch Changes

- 8728691: Foundry actions are now applied with their request ID as Foundry's `idempotencyKey`, so a retried action is applied at most once, and the Foundry backend declares `supportsIdempotency`. A replica now retries an action whose outcome is unknown, such as one interrupted by a timeout, instead of blocking it until someone acknowledges it. When an earlier attempt already applied the action (`ApplyActionAlreadyCompleted`), the action commits and every modeled type is read back. When an earlier attempt is still running (`ApplyActionAlreadyStarted`), the action is retried. A request ID that isn't a UUID is sent as a UUID derived from it. The OSDK packages move to their latest versions, and the new Foundry parameter and function types (time series references, interface object sets, principals, vectors and others) are read into the meta ontology.

## 0.4.1

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.

## 0.4.0

### Minor Changes

- 24dbbfc: Move the Foundry object-set watcher into `@party-stack/foundry-client`, at `@party-stack/foundry-client/object-set-watcher` and `@party-stack/foundry-client/object-set-watcher/callback`. `@party-stack/foundry-object-set-watcher` is no longer published. The watcher still opens its WebSocket with the client's `createWebSocket`, and reads and writes it through Effect's `Socket.fromWebSocket` instead of its own event listeners; a WebSocket that opens after its watch was cancelled is still closed. `effect` is a peer dependency of foundry-client, used only by the watcher.

## 0.3.2

### Patch Changes

- 38c2ef4: Drop the `@bobbyfidz/panic` dependency. Failed checks throw the same errors as before.

## 0.3.1

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

## 0.3.0

### Minor Changes

- 33f6858: auth + connections
