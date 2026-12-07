---
"@party-stack/ontology-spec": minor
---

`ontology generate` formats generated code with the project's own Vite+ (`vite-plus/fmt`), still in the generator's fixed style, instead of depending on oxfmt. oxfmt's optional `vite-plus` peer made every ontology package's install identity depend on each app's dev tooling, so workspace libraries and the apps using them could load different copies. Without Vite+ in the project, generated files are written unformatted, with a warning.
