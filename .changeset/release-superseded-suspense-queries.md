---
"@party-stack/dependency-patches": patch
---

The React DB patch releases a Suspense query that a component moved on from before it was ever ready, such as a search the next keystroke replaced, unless another component still renders it. Its load is cancelled at once, instead of running to the end and holding its demand for another 5 s. A component also keeps the query it last showed while a deferred render of a newer one is pending, instead of compiling it again.
