---
"@party-stack/runtime": minor
"@party-stack/ontology-storage": minor
---

Runtime.make now requires a Scope and provides one scheduler per partition. Register deadline sources, then start the scheduler to share a native alarm or the default process timer. Sources retain their own deadlines and recovery state.

Use scheduler.refresh after editing a deadline. The new Tables afterCommit helper coalesces notifications within a transaction and discards them on rollback.
