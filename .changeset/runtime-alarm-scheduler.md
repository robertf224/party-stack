---
"@party-stack/runtime": minor
---

Add an optional `Runtime.alarm` wake-up slot and a `Scheduler` that multiplexes named maintenance jobs over it. Wake capabilities distinguish hosts that can restart, best-effort background execution, and in-process timers; none promise punctual or exactly-once delivery. Job deadlines persist in the runtime's tables, with overdue work caught up once on re-registration.

Registrations and alarm handlers have exclusive scoped ownership. Concurrent registration, replacement during execution, and interruption preserve deadlines. Job failures are logged and follow their next scheduled deadline; persistence and alarm failures propagate for host retry. The process alarm retries failed wake handlers every second. `every(intervalMs, run)` supplies fixed-delay scheduling.
