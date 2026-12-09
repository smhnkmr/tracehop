# IBM Plex Sans Condensed and IBM Plex Mono

The `.woff2` files in this folder are unmodified copies of the Latin-subset font files
from two npm packages published by Fontsource:

| File | Package | Version |
|---|---|---|
| `ibm-plex-sans-condensed-latin-400-normal.woff2` | `@fontsource/ibm-plex-sans-condensed` | 5.3.1 |
| `ibm-plex-sans-condensed-latin-500-normal.woff2` | `@fontsource/ibm-plex-sans-condensed` | 5.3.1 |
| `ibm-plex-sans-condensed-latin-600-normal.woff2` | `@fontsource/ibm-plex-sans-condensed` | 5.3.1 |
| `ibm-plex-mono-latin-400-normal.woff2` | `@fontsource/ibm-plex-mono` | 5.3.2 |
| `ibm-plex-mono-latin-500-normal.woff2` | `@fontsource/ibm-plex-mono` | 5.3.2 |

- Typeface: IBM Plex, by IBM. Source of the packages: https://github.com/fontsource/font-files
- Licence: SIL Open Font License, Version 1.1. The full text, with each family's
  copyright notice, is in `LICENSE-ibm-plex-sans-condensed` and `LICENSE-ibm-plex-mono`
  in this folder.

They were taken from the packages with `npm pack` and copied here by hand, so the page
can be served as static files with no install step and loads its fonts from its own
origin. They are not npm dependencies of the page. `app.css` declares them with
`@font-face`; the `unicode-range` there is the packages' own Latin range.
