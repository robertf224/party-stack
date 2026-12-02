---
"@party-stack/ontology-replica": patch
---

A demand for one object no longer waits for a list of its type to finish loading.

A primary-key lookup waited for every earlier load of its type, in case one returned its row. An object opened while its type's list was still loading (a detail screen, a form's parameter defaults) showed nothing until the list was in.

Now a lookup takes what has already landed, and one that nothing serves yet fetches its own row at once. Fetch stamps keep the installs correct in either order, and if its fetch fails, a list of its type can still answer it. A lookup already served from stale coverage still waits for a covering refresh, since it blocks no reader. More generally, a load now waits only for earlier loads that provably answer it: its own older revision, or a load whose subset contains it.
