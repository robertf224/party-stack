---
"@party-stack/expo-worker": patch
---

Pass the worker's abort signal to its source loader. `expoWorkerSource` forwards it to the development bundle download from Metro, so closing a worker before it starts cancels the download.
