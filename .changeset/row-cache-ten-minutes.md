---
"@party-stack/ontology-replica": minor
---

Cached rows nothing protects are now collected 10 minutes after their last read, instead of 24 hours. Active demand, pins and pending actions still protect the rows they need. A replica with durable storage that should keep a longer offline cache, such as a SharedWorker or a device server, sets `cache.objects.minUnusedAgeMs` where it is created.
