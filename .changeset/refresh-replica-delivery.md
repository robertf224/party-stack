---
"@party-stack/ontology-backend": patch
"@party-stack/ontology-replica": patch
"@party-stack/expo-runtime": patch
"@party-stack/ontology-storage": patch
---

Expo replicas now read SQLite delivery pages asynchronously and yield while preparing rows. A newer view can replace an unpublished capture without any application configuration. Avoid redundant coverage scans, row reads and attachment updates when installing a new view.
