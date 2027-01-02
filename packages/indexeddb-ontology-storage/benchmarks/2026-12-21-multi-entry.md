# One native index for early and late projections

The driver now uses a single native multiEntry index. The [previous comparison](2026-12-20-layouts.md)
favored inline records for deep windows. A new exercise exposed the cost of modifying
wide rows just to add and remove an index. Version 3 uses compact records for these late
indexes and keeps the single-read path for indexes created before data arrives.

## Reproduce

In this package run `node benchmarks/layout.mjs disk` and `node benchmarks/layout.mjs churn`
with Playwright Chromium installed. Each starts with a fresh disk-backed profile and
synthetic data. These are local Chromium 149 timings in milliseconds. The late-index
fixture has one recording per baseline and two repetitions for the new write path.
They illustrate the tradeoff, with no latency guarantee across browsers or hardware.

The first fixture checks the IDs of 101 rows at 90% depth. It reports the median and
p95 of 40 samples after three warmups, then checks every membership after 5,000 edits.

|    Rows |   Ordered | Membership |
| ------: | --------: | ---------: |
|  10,000 | 1.1 / 1.4 |  1.2 / 1.3 |
| 100,000 | 1.5 / 2.0 |  1.6 / 2.5 |

The second fixture inserts 10,000 objects, builds a scalar and a membership index,
changes only unindexed text in the first 1,000 rows, drops the scalar index and
checks the surviving membership page before and after the drop. The earlier drivers
ran the same churn fixture with the previous layout selector.

|   Text | Driver              | Scalar build | Membership build |    Edit | Drop scalar |
| -----: | :------------------ | -----------: | ---------------: | ------: | ----------: |
|  1 KiB | v1 separate entries |          746 |             1490 |     112 |          40 |
|  1 KiB | v2 inline           |          810 |             1103 |     107 |        1376 |
|  1 KiB | v3 compact          |      497–519 |          630–646 |  98–103 |       39–40 |
| 16 KiB | v1 separate entries |         1009 |             1863 |     472 |          37 |
| 16 KiB | v2 inline           |         4284 |             5603 |     574 |        4881 |
| 16 KiB | v3 compact          |      798–804 |          885–897 | 202–413 |       38–58 |

A late index still costs an extra payload lookup. Sparse edits may also update more
records than an inline index. Sorted batches can skip unchanged auxiliary records.
The browser version change still holds exclusive access for the whole v1 conversion,
which took about 24 seconds at 100,000 rows in the earlier experiment. That cost
doesn't recur when opening an upgraded database or adding a new logical index.
