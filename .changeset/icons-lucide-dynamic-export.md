---
"@party-stack/icons-lucide": patch
---

Require lucide-react 1.69 or later. `@party-stack/icons-lucide` imports `lucide-react/dynamic`, which earlier lucide-react versions didn't list in an exports map, so Node's ES module resolver couldn't load it outside a bundler: in server-side rendering and tests, consumers had to bundle the package themselves. 0.2.1 allowed any lucide-react from 1.31.
