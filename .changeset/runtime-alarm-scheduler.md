---
"@party-stack/runtime": minor
"@party-stack/ontology-storage": minor
---

Runtime.make now requires a Scope and provides one scheduler per partition. Register deadline sources, then start the scheduler to share a native alarm or the default process timer. Sources retain their own deadlines and recovery state.

Use scheduler.refresh after editing a deadline. Tables beforeCommit enlists local work in the same write for transactional alarms. For other adapters afterCommit coalesces notifications and discards them on rollback.
