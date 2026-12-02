---
"@party-stack/ontology-replica": patch
---

A demand for one object no longer waits for a whole list of its type to finish loading.

Loads of one object type run in order, so that a list which lands covers the objects asked for with it. A primary-key lookup therefore waited for every earlier load of its type, however long: an object opened while its type's list was still loading (a detail screen, a form's parameter defaults) showed nothing until the list was in.

It now waits for those loads only briefly (`demand.lookupWaitMs`, 300 ms by default). Past that, its own row is fetched alongside them, and whichever answers first settles the demand; if its own fetch fails, the list can still answer it. A list that lands within the wait still covers the object without a second request. Zero fetches at once, and `Infinity` keeps the old behaviour.
