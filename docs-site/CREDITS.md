# Credits

The project page reuses source from the open-source projects below. The files under
`third_party/` are verbatim copies taken at the commit named here, each with the licence file of its
project. Code in `src/` that is adapted from them says so in its header comment.

| Project | Stars (2026-12-04) | Licence | Commit | Files copied verbatim | Used for |
| --- | --- | --- | --- | --- | --- |
| [lucide-icons/lucide](https://github.com/lucide-icons/lucide) | 26,250 | ISC; `search`, `server`, `terminal`, `upload`, `download` and `x` derive from Feather (MIT, Cole Bemis), whose text is in the same LICENSE file | `8e3f283942b76e31d97515695d2cc250db1f2fa4` | `third_party/lucide/icons/*.svg` (13 icons), `third_party/lucide/LICENSE` | Navigation icons, the conversion flow block, the format search box |
| [shadcn-ui/ui](https://github.com/shadcn-ui/ui) | 129,888 | MIT | `4057453399be6b9737a1645da46a78acc415c93a` | `third_party/shadcn-ui/input.tsx`, `badge.tsx`, `toggle.tsx` (from `apps/v4/registry/new-york-v4/ui/`), `third_party/shadcn-ui/LICENSE.md` | Size, radius, focus ring and pressed state of the format search input and the category toggles, and the pill shape of the extension badges |
| [withastro/starlight](https://github.com/withastro/starlight) | 9,700 | MIT | `9fdf3d34b064513c2cd973f9294cb62603974495` | `third_party/starlight/Steps.astro` (`packages/starlight/src/user-components/`), `third_party/starlight/fluid-grid.astro` (`docs/src/components/`), `third_party/starlight/LICENSE` | Numbered, guide-lined steps for the conversion flow block; the fluid auto-fit grid for the format list |

The Starlight, Astro, Geist and Wanted Sans packages are installed from npm and listed in
`package-lock.json`. `src/styles/fonts.css` repeats the Latin `@font-face` rules of
`@fontsource-variable/geist` and `geist-mono` (SIL OFL 1.1) and drops the other scripts.
