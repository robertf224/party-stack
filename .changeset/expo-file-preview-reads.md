---
"@party-stack/expo-runtime": patch
---

Read cached attachments in the persistent Expo runtime with bounded, read-only file handles. A handle that fails to close no longer affects the read's result.

Creating an unnamed attachment again under the same ID no longer fails with a conflict. The store reported its hashed filename as the attachment's name. Files whose type Expo can't determine are now reported as `application/octet-stream`.

The file store can also look up a local URI by storage key without streaming bytes through JavaScript. Look up the URI for each use because storage may delete the file after release, eviction or replacement. The attachment ID lookup in #333 checks retention before resolving the URI.
