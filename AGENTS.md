# Hemicycle

One French National Assembly vote → one 16:9 card ready to post, with a short neutral text. Public product, no account. Publishable repository: no
secrets, hosts, ports or personal data here; `<LIKE_THIS>` marks a deployment-specific value. `README.md` (French) covers the product and the
front end.

## Commands
```bash
npm install && (cd server && npm install)   # npm, not pnpm: the pnpm lockfile is a leftover
bash scripts/setup-venv.sh                  # cairo/pango and the Python environment, once
node scripts/daily.mjs                      # first run and every fresh deployment: downloads the open data, builds every index
(cd server && npm start)                    # API
npm run dev                                 # front end
npm test
./deploy.sh                                 # install → tests (a failure stops it) → build → restart → health check
```
Everything runs without secrets: model calls are off unless `SCRUTIN_LLM=on`. Roll back: check out the previous commit and run `./deploy.sh`.
Health: `GET /api/hemicycle/health`; the stamp in `storage/index/meta.json` must move every day.

## Rules that hold the product together
1. **A failed QA shows nothing**: no image, no text, no download. Say what was expected and what was found, and link the source. A card on
   unverified arithmetic is a fake.
2. **Model text always passes `server/neutrality.mjs`.** The default is text without a model. A visitor's request for an amendment page never
   triggers a model call: pages read the cache only.
3. **A confident match (one candidate, score ≥ 0.85) stays a single action**: never add a confirmation screen.
4. **The source link is never in the post text.** The text goes alone, the source goes as a reply; two blocks, two copy buttons.
5. **Never commit `storage/raw/`** (members' contact details) nor the derived indexes: a checkout would put back an old version and break
   freshness. `storage/raw/` is the only input that cannot be rebuilt if the source site goes away.

## Traps
1. **Safari clipboard**: `ClipboardItem` must receive the *promise* of a blob. Awaiting `fetch()` first makes iOS paste nothing
   (`src/lib/clipboard.ts`).
2. **`credentials: "same-origin"`** on the image fetch is deliberate, even on a public site.
3. **Three image sizes**: `preview` to display, `pngShare` to copy (under the network's size cap, safe on iOS), the 4K master only to download.
4. **`dist/` is tracked in git**: a deploy leaves changes to commit.
5. **A clone does not build alone**: `src/index.css` imports a stylesheet from outside the repository, and `SCRUTIN_PY` and `SCRUTIN_CLAUDE_CLI`
   default to paths of the reference machine.
6. **The pipeline jobs share one lock.** A long job blocks the poll: keep new batches bounded in number and time.

Before changing the data pipeline, a schedule, the downloader or a cache, read `docs/PIPELINE.md`.
