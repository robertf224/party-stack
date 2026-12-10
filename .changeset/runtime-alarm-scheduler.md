---
"@party-stack/runtime": minor
---

`Runtime` can carry an `alarm`: one wake-up slot ("wake no later than T") with a stated guarantee (`wakes-host`, `best-effort` or `while-running`), for hosts whose platform can wake them, such as a Durable Object. A new `Scheduler` service multiplexes named jobs onto that alarm, or onto a timer in the process when the runtime has none (`makeProcessAlarm`). Job deadlines are kept in the runtime's tables, so a deadline missed while the host was down runs when the job is registered again. Hosts call `runDue` when woken. `every(intervalMs, run)` makes a periodic job.
