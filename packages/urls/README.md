# @party-stack/urls

Extend URLs and join pathnames. `Urls.extend` appends to a base URL's own path, where
`new URL(path, base)` replaces the base's last segment, and sets search parameters, port, host or
hash. It has no dependencies, so it works in apps, workers and functions alike.

```ts
import { Pathnames, Urls } from "@party-stack/urls";

Urls.extend("https://gateway.example.com/forms", { pathname: formId, searchParams: { token } });
// https://gateway.example.com/forms/<formId>?token=<token>

Urls.extend(foundryUrl, { pathname: Pathnames.join("workspace", "ontology", "action-type", rid) });

Pathnames.join("a/", "/b", "c"); // "/a/b/c"
```

`Urls.extend` merges search parameters, joins pathnames, and replaces the other parts. It takes a
`URL` or a string and returns a new `URL`; an invalid string throws, as `new URL` does.

## Imports

`Urls` and `Pathnames` are module namespaces, as in Effect. For the best tree shaking, import a
module directly: `import * as Urls from "@party-stack/urls/Urls"`. The package has no side effects.
