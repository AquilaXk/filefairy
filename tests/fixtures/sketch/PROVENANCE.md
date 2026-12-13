# Sketch and sK1 fixtures

Small drawings for `tests/sketch-reader.test.ts` and `tests/sketch-pairs.test.ts` (policy decisions, entry 523).

| File | Origin | Licence |
|---|---|---|
| `shapes.sk` | Written for this repository from the behaviour specification of the format: rectangles with and without corner radii, a circle, an arc, a path with two sub-paths, a dashed curve with an arrow head, a mask group, a text, a hidden layer and a guide layer | Apache-2.0, as the repository |
| `pages.sk1` | Written for this repository from the same specification: two pages, a master layer, CMYK, spot and RGB colours with opacity, a text of two lines and a 2 by 2 PNG picture | Apache-2.0, as the repository |
| `gradients.sk` | Written for this repository from the same specification: a linear, a radial and a conical gradient | Apache-2.0, as the repository |
| `third-party-superconv.sk1` | `Tests/Corpus/generated/sample.sk1` from an MIT-licensed sK1 corpus at commit 93f0d4b8158ea74d86bdd53bad8bd9ea34a2581e (SHA-256 `b6b42bbfa1e326c0d01648671a727d70863d30b92f63edad50de1f53c33a79ee`), a drawing written by a third-party writer, not by the sK1 editor: its colours are lists such as `["CMYK",[...],1.0,""]` and its text is a string argument | MIT |
| `third-party-magic-only.sk1` | `test_data/wikidata/wikidata-29905362-signature-0.sk1` from an Apache-2.0 file-signature test suite at commit 27932928cc194699414f8661d92f6b636fb88c2c (SHA-256 `c7c6fdf064d89cd90536f7aeb27116d5e35cc0cf633811712d09ae1972d6b961`), six bytes: the header `##sK1 ` and no drawing | Apache-2.0 |

The real drawings of the real-world corpus (`bench/realworld/manifest.json`, sources `qt-doc-diagrams`, `warmux-maps`, `autotrace-tests`, `onelife-art`, `r74n-icons`, `mmmv-notes-logo`, `super-converter-corpus`) are fetched by digest for testing and are not committed here. Drawings with no licence were not used.
