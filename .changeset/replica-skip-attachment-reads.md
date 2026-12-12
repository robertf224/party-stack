---
"@party-stack/ontology-replica": patch
---

Installing a delivery no longer reads back the rows it wrote for object types that cannot hold attachments, or when the replica has no blob storage. That read decoded every installed row a second time.
