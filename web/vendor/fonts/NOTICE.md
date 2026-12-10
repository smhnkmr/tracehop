# Public Sans and IBM Plex Mono

The `.woff2` files in this folder are unmodified copies of the Latin-subset font files
from two npm packages published by Fontsource:

| File | Package | Version |
|---|---|---|
| `public-sans-latin-400-normal.woff2` | `@fontsource/public-sans` | 5.3.1 |
| `public-sans-latin-500-normal.woff2` | `@fontsource/public-sans` | 5.3.1 |
| `public-sans-latin-600-normal.woff2` | `@fontsource/public-sans` | 5.3.1 |
| `public-sans-latin-700-normal.woff2` | `@fontsource/public-sans` | 5.3.1 |
| `ibm-plex-mono-latin-400-normal.woff2` | `@fontsource/ibm-plex-mono` | 5.3.2 |
| `ibm-plex-mono-latin-500-normal.woff2` | `@fontsource/ibm-plex-mono` | 5.3.2 |

- Typefaces: Public Sans, by the Public Sans Project Authors (the US Web Design
  System, https://github.com/uswds/public-sans), and IBM Plex Mono, by IBM. Source of
  the packages: https://github.com/fontsource/font-files
- Licence: SIL Open Font License, Version 1.1. The full text, with each family's
  copyright notice, is in `LICENSE-public-sans` and `LICENSE-ibm-plex-mono` in this
  folder.

They were taken from the packages with `npm pack` and copied here by hand, so the page
can be served as static files with no install step and loads its fonts from its own
origin. They are not npm dependencies of the page. `app.css` declares them with
`@font-face`; the `unicode-range` there is the packages' own Latin range.
