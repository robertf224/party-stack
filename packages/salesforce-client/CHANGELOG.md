# @party-stack/salesforce-client

## 0.2.1

### Patch Changes

- 125cee3: Declare `sideEffects` in package.json, so bundlers can drop the modules an app imports but doesn't use. `@party-stack/design-system` lists its CSS.

## 0.2.0

### Minor Changes

- 64cdb0b: Make the Salesforce client an Effect service.

    - `@party-stack/salesforce-client`: `SalesforceClient` is a service over `HttpClient`, built with `SalesforceClient.make` or `SalesforceClient.layer` in place of `createSalesforceClient`. Operations return Effects, decode responses with Schema, and fail with a `SalesforceError` whose reason is `ApiError`, `TransportError`, `InvalidResponse` or `InvalidConfiguration`; `SalesforceApiError` is gone. Interruption replaces `withSignal`. `@party-stack/salesforce-client/testing` provides a stub client and error constructors.
    - `@party-stack/salesforce-ontology`: the backends and metadata loaders call the client in Effect and map its errors to `BackendError` with `toBackendError`. `makeSalesforceConnectionClient` returns the Effect client.
    - `@party-stack/connect`: `toHttpClient(egress)` serves a connection's egress as an Effect `HttpClient`. An egress failure is the cause of its `TransportError`.

## 0.1.3

### Patch Changes

- 38c2ef4: Drop the `@bobbyfidz/panic` dependency. Failed checks throw the same errors as before.

## 0.1.2

### Patch Changes

- bf65731: Migrate workspace builds and checks to Vite+ and TypeScript 7, with shared library and TanStack Start configuration packages. Preserve unbundled ESM library outputs and declarations, enable React Compiler for Start apps, and update React Table to v9.

    Clean up lint findings across packages, fix HTTP header normalization, enable automatic indexing for local collections, and migrate Devtools live queries to the current TanStack DB API. Ontology generation no longer depends on Prettier; generated files retain their existing header and can be formatted by the consuming project.

    Update the Vite React plugins and their React Compiler integration, and test React libraries and example apps against React 19.3.

## 0.1.1

### Patch Changes

- cd0b360: improve salesforce integration, fix outbox settlement + handle missing pks
