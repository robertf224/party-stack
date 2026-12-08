---
"@party-stack/salesforce-client": minor
"@party-stack/salesforce-ontology": minor
"@party-stack/connect": minor
---

Make the Salesforce client an Effect service.

- `@party-stack/salesforce-client`: `SalesforceClient` is a service over `HttpClient`, built with `SalesforceClient.make` or `SalesforceClient.layer` in place of `createSalesforceClient`. Operations return Effects, decode responses with Schema, and fail with a `SalesforceError` whose reason is `ApiError`, `TransportError`, `InvalidResponse` or `InvalidConfiguration`; `SalesforceApiError` is gone. Interruption replaces `withSignal`. `@party-stack/salesforce-client/testing` provides a stub client and error constructors.
- `@party-stack/salesforce-ontology`: the backends and metadata loaders call the client in Effect and map its errors to `BackendError` with `toBackendError`. `makeSalesforceConnectionClient` returns the Effect client.
- `@party-stack/connect`: `toHttpClient(egress)` serves a connection's egress as an Effect `HttpClient`. An egress failure is the cause of its `TransportError`.
