---
"@party-stack/ontology-replica": patch
---

Opening a replica does less work for each object type. It no longer rebases when no action is
pending (overlays hold only pending actions' predictions, and every rebase commits with its
write, so they are already empty), and it ensures primary-key indexes only for types it has not
indexed before, which it records, instead of reading every type's index catalog. Opening also
reports spans for its phases (`Replica.make.*`).
