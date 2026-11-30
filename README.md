# LNReader plugin: AbertoVerse

An [LNReader](https://github.com/LNReader/lnreader) plugin repository for
[AbertoVerse](https://abertoverse.com).

## Install in LNReader

In the app, open **More → Settings → Repositories**, add this URL:

```
https://raw.githubusercontent.com/flaccidQQ/lnrepo/main/dist/plugins.min.json
```

…or open this link on the phone to add it in one tap:

```
lnreader://repo/add?url=https%3A%2F%2Fraw.githubusercontent.com%2FflaccidQQ%2Flnrepo%2Fmain%2Fdist%2Fplugins.min.json
```

Then install **AbertoVerse** from the plugin list in **Browse** (English).

## Layout

| Path | What |
| --- | --- |
| `plugins/english/abertoverse.ts` | plugin source |
| `public/static/src/en/abertoverse/icon.png` | 96x96 icon |
| `repo.config.json` | public URL the files are served from; pinned toolchain commit |
| `scripts/build.mjs` | builds `dist/` |
| `dist/` | **committed** build output that the app downloads |

## Building

Requires Node.js 22+ and git.

```sh
npm run build   # compile into dist/
npm run check   # build, then run the live-site check against abertoverse.com
```

Plugins have to be compiled exactly like the official repository does it (ES5/CommonJS
for the Hermes runtime, with the `@libs/pluginError` fallback inlined). So the build
script doesn't reimplement that: it clones
[LNReader/lnreader-plugins](https://github.com/LNReader/lnreader-plugins) at the commit
pinned in `repo.config.json` into `.cache/` and uses its compiler settings and minifier.
To use an existing checkout instead, set `LNREADER_PLUGINS=/path/to/lnreader-plugins`.

The plugin source imports `@/types/plugin` and `@libs/*`. Those are resolved by the
LNReader app at run time and from the toolchain at build time, so they aren't vendored here.

## Releasing a change

1. Edit the plugin and **bump `version`** (the app only offers an update when
   the version goes up).
2. `npm run check`
3. Commit `plugins/`, `public/` **and** `dist/`, then push to `main`.

## Changing where it's hosted

Edit `baseUrl` in `repo.config.json` (it must be publicly readable, since the app
downloads anonymously), run `npm run build`, and commit `dist/`. Every URL in the
manifest is derived from `baseUrl`.
