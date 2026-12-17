# Developing on Lexema

Lexema turns the Kaikki/Wiktextract Italian dictionary dump into source-grounded
search candidates. Today the repository holds the Italian source adapter, the
candidate resolver, a validation CLI, the research that checked them, the
importer that writes D1, the exact lookup over it, and a Worker serving the
search page locally. The same Worker is live at https://lexema.fyi, without a
database yet, so a search there says the lookup failed
([how to deploy it](./docs/DEPLOY.md)).

This is the builder's door. For what Lexema *is*, see [README.md](./README.md).

## Quickstart

```sh
pnpm install --frozen-lockfile
pnpm run typecheck                    # tsc --noEmit over src/ and test/
pnpm test                             # the unit tests; no dictionary data needed
pnpm --filter @lexema/web typecheck   # the Worker's own tsc, over web/ and the
                                      # lookup layer it imports
```

`.nvmrc` pins Node 24 for CI; the checks also pass on Node 26. GitHub Actions runs
all three on a pull request, a merge queue entry or a push to `main` that
changes more than Markdown ([ci.yml](./.github/workflows/ci.yml); [CI gates](#ci-gates)
names the Markdown files that still count). The web typecheck runs `wrangler types`
first, which generates from `wrangler.jsonc` and needs no Cloudflare account. It
reads secrets from the empty [web/typecheck.env](./web/typecheck.env), never from a
local `web/.dev.vars`, so it gives the same answer on a laptop as in CI.

The unit tests run both schemas on Node's built-in SQLite, which accepts some SQL
that Cloudflare D1 refuses: D1 rejected a long `GLOB` in a `CHECK` that every
test passed ([#167](https://github.com/povlabs/lexema/issues/167)). So the `d1`
job of [ci.yml](./.github/workflows/ci.yml) runs `pnpm run seed:dev` into a fresh
local D1, then `pnpm run db:check-d1`, then `pnpm run api-key create`, as in
[call the JSON API](#call-the-json-api). It runs only on a change to what those
commands read; [CI gates](#ci-gates) lists the paths. A `CHECK` runs only when a row is
written, so `db:check-d1` builds the app database in a throwaway local D1 and
writes one valid row to every table the app migrations create
([src/db/app/sampleRows.ts](./src/db/app/sampleRows.ts),
[#330](https://github.com/povlabs/lexema/issues/330)). It fails when D1 refuses
a row, or when a migration creates a table with no row there; a new app table
needs one, which `test/sampleRows.test.ts` also checks on Node's SQLite.

The `test` script finds its files by pattern, so a new test needs no edit to
[package.json](./package.json). It runs `test:root`, which runs `test/*.test.ts`,
then `test:web`, which runs `web/test/*.test.ts` and `web/test/*.test.tsx`; Node
expands the quoted patterns and does not look into subfolders. CI runs the two
suites in two jobs side by side, `test:root` in `check` and `test:web` in
`test-web`. The web run uses the web workspace's `tsconfig.json`, because its tests
render React pages, and passes `--experimental-test-module-mocks`, which
`mock.module` needs. The integration test lives in `test/integration/`, so the
pattern skips it and only `test:integration` runs it.

### Adding a dependency

Every dependency's version lives once, in the `catalog:` block of
[pnpm-workspace.yaml](./pnpm-workspace.yaml). A new dependency goes into the
catalog first; its `package.json` entry is then `"catalog:"`, never a version.
`fabrika guard catalog-guard check` reds a manifest that pins one. The one named catalog, `node22`, keeps the root's `@types/node` on Node
22 while the Worker uses 26.

### Patched dependencies

A few packages carry a small local fix made with `pnpm patch`. Each patch is a
file under [patches/](./patches/), recorded in `patchedDependencies` in
[pnpm-workspace.yaml](./pnpm-workspace.yaml). pnpm fails the install when a
patch no longer applies, so upgrading a patched package means redoing its patch
on the new version, or dropping the patch once upstream ships the fix.

| Package | Patch | Why |
|---|---|---|
| `@base-ui/react` 1.8.0 | [patches/@base-ui__react@1.8.0.patch](./patches/@base-ui__react@1.8.0.patch) | `AriaCombobox` and `AutocompleteRoot` build their `Intl.Collator` only when a filter uses it, so the search field's `filter={null}` never builds one ([#924](https://github.com/povlabs/lexema/issues/924)). |

To redo a patch on a new version, run `pnpm patch @base-ui/react@<version>`,
apply the same change to the `.mjs` and `.js` builds of
`combobox/root/AriaCombobox` and `autocomplete/root/AutocompleteRoot`, run
`pnpm patch-commit <dir>`, and check that `pnpm-workspace.yaml` kept its
comments. Remove the old patch file.
[web/test/comboboxCollator.test.tsx](./web/test/comboboxCollator.test.tsx)
fails when the change is missing.

### Checks that need the dataset

```sh
pnpm run test:integration   # streams the real file through the adapter
pnpm run validate           # writes a report under the ignored artifacts/
```

Both read the original `it-extract.jsonl.gz` from `.data/source/`. On first use
they fetch it from `source/` in `povlabs/lexema-data` and check its SHA-256
against [archiveFacts.ts](./src/source/archiveFacts.ts) before reading it
([sourceCache.ts](./src/source/sourceCache.ts)). The same holds for the
`measure:*` scripts and for the dump they read. Git ignores the cache and CI
never fills it. A file that fails its check is refused, not read. A newer
download from kaikki.org is a different snapshot, so do not substitute one and
assume the numbers still hold. `--input` names another copy for `validate`.
`pnpm run source:fetch` fills the cache by itself, for a command such as
`seed:dev` that reads only the path it is given.

### Time exact lookup

```sh
pnpm run bench:lookup
```

This needs no dataset. It writes a seeded synthetic archive at two sizes, seeds
each through the seed's own SQL generator into a scratch SQLite file, and times
lemma-link resolution through the `form_of_candidate` view against the inlined
join lookup uses. It stops without timing if the two return different rows.
`--records`, `--seed`, `--iterations` and `--warmups` change the run; setting
`SEED_INPUT` (and optionally `SEED_RELEASE`), as for `pnpm run seed:dev`, times
a real archive instead. Why the two forms differ is in
[the lookup design](./docs/LOOKUP_DESIGN.md#the-view-that-costs-four-orders-of-magnitude).

### Time the tap

`POST /v1/tap` ([docs/TAP.md](./docs/TAP.md)) answers with a `server-timing`
header (`span`, `candidates`, `tagger`, `rank`, in ms) and logs one `tap`
line without the sentence. Its bench and test set live in `web/bench/tap/` and
read two things from this machine only: `TAP_DICTIONARY`, a SQLite dictionary
seeded from the release archive, and a lisvo checkout (read-only), whose texts
are never committed (the test set keeps their id, SHA-256 and offsets).

```sh
TAP_DICTIONARY=… pnpm run bench:tap local ../lisvo            # model cold load, heap, tagging and answer time, R0 accuracy
TAP_PREVIEW_KEY_FILE=… pnpm run bench:tap preview ../lisvo direct https://<name>.api-preview.lexema.fyi
TAP_DICTIONARY=… pnpm run tap:tags ../lisvo --check           # the ported tagger against lisvo's own, every test sentence
```

`tap:test-set:draw`, `tap:test-set:brief` and `tap:test-set:check` remake
`src/bench/tap/testSet.jsonl`; how it was labelled is in
[src/bench/tap/README.md](./src/bench/tap/README.md). A Worker's clock stands
still between I/O, so on Cloudflare `tagger` and `rank` read 0 and the
model's parse shows only in the first tap's end-to-end time; the local run
gives those numbers.

### Diff every word page before and after a change

```sh
pnpm run diff:pages                    # base: where HEAD left origin/main; head: HEAD
pnpm run diff:pages <base> <head>      # any two commits
SEED_INPUT=.data/source/it-extract.jsonl.gz pnpm run diff:pages   # the whole release
pnpm run diff:pages --words <file>     # also ask the words in <file>, one per line
```

It checks each commit out into its own linked worktree, seeds a local
dictionary there with that commit's `pnpm run seed:dev`, and renders the page
of every word either seed knows with that commit's site code. Those words are
every headword and every word a `form_of` edge names, so a declared lemma's
page, like *verbalizzare*'s, is compared too
([pageWords.ts](./web/pageDiff/pageWords.ts)). It renders through the page's
search and its own
`Outcome` component, which builds the page with
[wordPage.ts](./web/lib/dictionary/wordPage.ts). Both sides render through the
running tree's [renderPages.ts](./web/pageDiff/renderPages.ts). It prints
Markdown: pages compared, changed, added and removed, and the words of each.
The fixture takes about two minutes. The whole release is a heavy job: run it
alone. `PAGE_DIFF_WORK=<new dir>` keeps the work directory and each side's
snapshot.

Pass `--words` when the change should open pages for words no record heads
and no edge names, such as clitic forms like *raccontarvi*. Only a word the
run asks for can show as added. Give it the words the change targets, for
example the missing words of
[the missing-word count](./reports/2026-10-11-missing-common-words.md) the
change fixes. Repeat `--words` for more files.

Every pull request that changes lookup or dictionary data posts the printed
summary as a comment, from a run against the whole release. Say why each
changed or removed page changed; a page already on the site that should not
change is a bug in the pull request.

### Run the search page

The page answers from a seeded local D1. `pnpm run seed:dev` seeds it from the
committed fifty-word fixture, so a fresh clone needs no archive; the full release
needs the archive, as [RUN_AN_IMPORT.md](docs/RUN_AN_IMPORT.md) describes. A
search needs that local D1; the deployed Worker has none yet.

```sh
pnpm run seed:dev
pnpm --filter @lexema/web build
```

`pnpm run seed:state <directory>` puts a seeded state at a new directory in about
a second. It copies a state kept for the seed's inputs in the main checkout's
`.data/seeded-states/`, and runs `seed:dev` first when none is kept
([src/import/seededStates.ts](./src/import/seededStates.ts)). `fabrika ui render`
starts the page this way ([.fabrika.jsonc](./.fabrika.jsonc)).

See [how to run the search page](./docs/RUN_THE_SITE.md) for the full recipe,
[how to deploy it](./docs/DEPLOY.md) for production,
[why the search page works this way](./docs/WEB.md) for the design, and
[the development seed](./docs/DEV_SEED.md) for what the seed covers.

### Call the JSON API

The same Worker answers a private JSON API on its own host,
`https://api.lexema.fyi/v1`, and `http://api.localhost:8790/v1` locally (epic
[#148](https://github.com/povlabs/lexema/issues/148); how each host is reached
is in [how to run the search page](./docs/RUN_THE_SITE.md#reach-each-host)).
Every request needs an
API key in the `X-API-Key` header. Keys live in the local app database,
`APP_DB`, which the seed migrates.
The CLI below makes admin keys, which belong to no developer account and carry
their own per-minute limit; a key a developer makes for their own account is an
owned key ([src/api/ownedKeys.ts](./src/api/ownedKeys.ts)), which carries none:
its limits are its account's plan's, and without a serving plan it answers a 402
`plan_required` ([#161](https://github.com/povlabs/lexema/issues/161)). Locally,
give the account a plan with `pnpm run plan enterprise` (below).

```sh
pnpm run api-key create --label "learning app" --per-minute 60
pnpm run api-key revoke 3
```

`create` prints the new key's id and the key itself, once. Only the key's SHA-256
is stored, so a lost key is revoked and replaced, never read back. `revoke`
takes the id. Both write to the `APP_DB` in `SEED_STATE` (default
`.data/seed-state`), the app database `pnpm run seed:dev` migrates, and
re-seeding drops every key with it.

#### On production

`--remote`, as the first argument, sends the same command to production's app
database, `lexema-app`, by its real id
([#737](https://github.com/povlabs/lexema/issues/737);
[src/db/productionD1.ts](./src/db/productionD1.ts)). `pnpm run plan` takes it
the same way ([set an Enterprise plan](#set-an-enterprise-plan)).

```sh
pnpm run api-key --remote create --label "Lisvo" --per-minute 60
pnpm run api-key --remote revoke 3
```

Only Huey runs it, with his own Wrangler login (`pnpm --dir web exec wrangler
login`); no agent and no CI job does. Before anything is sent, it checks that
the account holds `lexema-app` under the id in
[web/builds/productionAppDatabase.ts](./web/builds/productionAppDatabase.ts), and
refuses a missing database, another id, or the shared dictionary. Before the
first write it names the database and the command, and writes only once you
type `lexema-app`; any other answer writes nothing and exits 1. A new key is
printed once, as locally. Wrangler's answers are never printed, and a failure
quotes Wrangler with any key hash cut out.

A local database seeded before
[#167](https://github.com/povlabs/lexema/issues/167) has no `owner_account_id`,
`display_prefix` or `last_used_at` on `api_key`, and no `deleted_at` on
`developer_account`, so `create` and every API call fail on the missing column.
One seeded before [#187](https://github.com/povlabs/lexema/issues/187) has no
`endpoints` or `expires_at` on `api_key`, so every API call fails on the missing column.
One seeded before [#190](https://github.com/povlabs/lexema/issues/190) has no
`display_name` on `provider_identity`, so signing in fails on the missing column.
One seeded before [#201](https://github.com/povlabs/lexema/issues/201) still has
`daily_units` on `api_key` and `units` on `api_key_usage`, so making a key and
every answered call fail.
One seeded before [#229](https://github.com/povlabs/lexema/issues/229) has the
hand-built sign-in's account, identity and session tables, not better-auth's,
so signing in fails on the missing columns. Its accounts are not carried over
([ADR 0017](./.decisions/0017-better-auth-and-drizzle-own-accounts.md)): after
re-seeding, sign in again and make your keys again. Sign-in also needs
`BETTER_AUTH_SECRET` in `web/.dev.vars`
([sign in locally](./docs/RUN_THE_SITE.md#sign-in-locally)).
One seeded before [#240](https://github.com/povlabs/lexema/issues/240) keeps
every app table in the dictionary database and has no `APP_DB`, so signing in,
the dashboard, every API call and the report box fail on the missing table.
Run `pnpm run seed:dev` again: it rebuilds the dictionary from
[src/db/schema.sql](./src/db/schema.sql) and the app database from the app
migrations ([change the database schema](#change-the-database-schema)), so make
its keys again afterwards. That section also gives the one command that builds
the app database alone, keeping the dictionary.
One migrated before [#260](https://github.com/povlabs/lexema/issues/260) has no
`subscription` or `enterprise_plan` table, so `pnpm run plan` fails on the
missing table. Apply the new migration with the command in that section, which
keeps every account and key.

With the Worker running as in [how to run the search page](./docs/RUN_THE_SITE.md):

```sh
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/lookup?q=andavano"
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/lookup?q=andare&pos=verb&fields=forms&mood=congiuntivo&tense=presente&person=noi"
```

`/lookup` takes optional filters, each once: `pos`, `match` (`exact`, `form` or
`any`), `fields`, `limit_definitions`, and the grammar filters `mood`, `tense`,
`person`, `gender` and `number`, in ADR 0015's Italian labels or English codes.
The accepted values are in
[web/worker/api/lookupFilters.ts](./web/worker/api/lookupFilters.ts). A value
outside them is a 400 `invalid_parameter` naming the parameter. Filters that
keep none of a found word's candidates answer 200 with empty `results`.

The other endpoints ([web/worker/api/endpoints.ts](./web/worker/api/endpoints.ts))
reuse the same lookup and never rank anew:

```sh
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/lemmatize?q=andavano"
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/exists?q=sale"
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/inflect?lemma=andare&mood=congiuntivo&tense=presente&person=noi"
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/suggest?q=sal"
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/nearby?q=mangare"
curl -i -H "X-API-Key: lx_…" "http://api.localhost:8790/v1/random?pos=noun"
curl -i -H "X-API-Key: lx_…" -H "content-type: application/json" -d '{"q":["sale","andavano"]}' "http://api.localhost:8790/v1/lookup/batch"
curl -i -H "X-API-Key: lx_…" -H "content-type: application/json" -d '{"sentence":"Lui sale le scale.","offset":4,"source":"it","gloss":"it"}' "http://api.localhost:8790/v1/tap"
```

`/inflect` takes `/lookup`'s grammar filters and is a 404 `unknown_lemma` for a
word that heads no record. `/random` takes `/lookup`'s `pos` and reads the
`source_record_by_pos` index, so a database seeded before it needs
`pnpm run seed:dev` again. `/lookup/batch` takes from 1 word up to the key's
calls a minute and answers one light result per candidate, or one
`found: false` per word not in the release.

The per-minute limit counts calls, as the day does: 1 per request, or 1 per word
for `/lookup/batch` ([src/api/calls.ts](./src/api/calls.ts); Huey on
[#216](https://github.com/povlabs/lexema/issues/216)). A request refused before
its calls are counted (a 400 bad `q`, parameter or body, a 403, 404 or 405) counts
nothing, toward the minute or the day; a 401 carries no limit headers
([web/worker/api/keyLimits.ts](./web/worker/api/keyLimits.ts)).

- An admin key's minute is a D1 row, so its answers carry exact
  `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`, and a 429
  `Retry-After` to the minute's end. Its answered calls are added to its D1 row
  for the day.
- An owned key is read with its account's plan state, in one read. With no
  serving plan (none, ended, past due, cancelled past its end, or an Enterprise
  period past `--until`, Huey on [#222](https://github.com/povlabs/lexema/issues/222))
  it answers 402 `plan_required`. A failed payment stops the keys until it goes
  through ([#571](https://github.com/povlabs/lexema/issues/571)). Its minute is its
  plan's rate, shared by all the account's keys and counted by the `CALLS_60`
  (Starter) or `CALLS_300` (Pro) Rate Limiting binding keyed by account id, or,
  for another Enterprise rate, by the account meter. Its answers carry
  `RateLimit-Limit`, and a rate 429 `Retry-After: 60`. Its calls are counted
  against the plan's allowance for the billing period by the account meter, a
  Durable Object per account
  ([src/api/accountMeter.ts](./src/api/accountMeter.ts)), in one call per
  request; the call past the allowance is a 429 `allowance_exceeded` naming the
  period's end, with `Retry-After` in seconds to it. Calls reach
  `api_key_usage` at most a minute later. Its `last_used_at` is written at most
  once a minute.

An API request is never counted against the site's per-visitor limits.

The reference a key holder reads is `developers.lexema.fyi/docs`, beside the
landing page at `/` and `/pricing`; `lexema.fyi` links to that site from its
footer and has no `/developers` page. The docs are one page per sidebar item,
`/docs` and `/docs/<page>`, listed in
[web/lib/developers/docsPages.ts](./web/lib/developers/docsPages.ts). What they state is
[web/lib/developers/apiReference.ts](./web/lib/developers/apiReference.ts), and
[web/test/developers.test.tsx](./web/test/developers.test.tsx) sends every example
they print to the API, runs each JavaScript example against it, and fails when an
answer differs, so a change to an answer changes the example with it. It also
fails when a sidebar link reaches no page. The
pricing page's "What counts as a call" table is read from the same call map the API charges by.

### Set an Enterprise plan

Starter and Pro come from Stripe: the Stripe plugin keeps each account's
subscription in `subscription`. Enterprise is set by hand, with its own calls,
rate and period, in `enterprise_plan`
([src/billing/planCli.ts](./src/billing/planCli.ts); the plans and their numbers
are [src/billing/plans.ts](./src/billing/plans.ts), epic
[#161](https://github.com/povlabs/lexema/issues/161)):

```sh
pnpm run plan enterprise 3 --calls 20000000 --per-minute 1000 --from 2026-10-01 --until 2026-11-01
pnpm run plan end 3
```

The number is the developer account's id. The period runs from the start of
`--from` up to the start of `--until`, both UTC days, and nothing renews it: from
`--until` on, the account's keys answer 402 until the next period is set with
`enterprise` again, which replaces the account's row.
An account that still holds a Starter or Pro plan, serving or past due, is
refused until that plan is cancelled in Stripe. Bad flags print the usage line and exit 1. Both commands
write to the `APP_DB` in `SEED_STATE`, as `pnpm run api-key` does.

On production, `--remote` comes first, with the same checks, typed
confirmation and Wrangler login as [`pnpm run api-key --remote`](#on-production),
and only Huey runs it:

```sh
pnpm run plan --remote enterprise 3 --calls 20000000 --per-minute 1000 --from 2026-10-01 --until 2026-11-01
pnpm run plan --remote end 3
```

### Suspend a developer account

A suspended account still signs in, but its dashboard and settings show only a
card saying it is suspended, with *Delete account*. Its keys are not revoked:
each answers 403 `account_suspended` until the suspension is lifted. Every
dashboard and billing action but deleting the account and signing out is
refused ([src/accounts/suspension.ts](./src/accounts/suspension.ts),
[#573](https://github.com/povlabs/lexema/issues/573)):

```sh
pnpm run account suspend 3 --reason "Resold the API."
pnpm run account lift 3
```

The number is the developer account's id, and the reason is 1 to 500
characters. `suspend` also cancels at once every Stripe subscription that may
still bill the account, as deleting it does, expires every Checkout the account
opened and has not paid, and puts the fingerprint of each card on its Stripe
customer on a Radar block list, so the same card cannot pay from a new account.
A Checkout paid just before the suspension reached Stripe still makes a
subscription; the webhook cancels it at once and emails nothing. `lift` takes those items off the list again, and leaves the
subscriptions cancelled. Stripe is reached with `STRIPE_SECRET_KEY` from the
environment, and the block list is `STRIPE_RADAR_BLOCK_LIST`, the id (`rsl_…`)
of a `card_fingerprint` value list made in the Stripe Dashboard; the command
never makes one. Without the list, the Radar step is skipped and the command
says so. Without the key, the Checkout step is skipped and says so, and a subscription that may still bill is named and the
command exits 1, with the account suspended all the same. Both commands can be
run again: a second `suspend` keeps the first time and reason and finishes any
Stripe step that failed. Both write to the `APP_DB` in `SEED_STATE`, as
`pnpm run plan` does.

### Review a reader's report

A report sent from a word page's *Segnala un errore* box waits in
`reader_report` until a person looks
([#12](https://github.com/povlabs/lexema/issues/12),
[src/readerReport/](./src/readerReport)):

```sh
pnpm run report list
pnpm run report list --all
pnpm run report answer 3 --outcome "Fixed upstream in Wiktionary." --by huey
```

`list` prints the waiting reports, oldest first, or every report with `--all`:
what the reader picked and said, and where its reading is in the local
dictionary, found by its source line
([docs/RECORD_IDENTITY.md](./docs/RECORD_IDENTITY.md#a-readers-report-names-a-line)).
`answer` records what the person found or did, once; a second answer is
refused. Answering erases the reader's note, so `list --all` prints no note for
an answered report; read it before you answer. The code made from the reader's
IP address is erased one hour after the report, by the Worker's cron trigger
([docs/WEB.md](./docs/WEB.md#why-a-report-is-stored-and-nothing-more)). Both
rules are Huey's ([#570](https://github.com/povlabs/lexema/issues/570)); the
report itself is kept. Neither command changes the dictionary or anything a
reader sees: a fix is made by hand, elsewhere. Both read the `APP_DB` and the
dictionary in `SEED_STATE`, as `pnpm run plan` does, so a local
`pnpm run seed:dev` drops every report and its answer with it. A remote seed
leaves reports alone.

Production's reports are not read here. Each new one gets a public GitHub issue
with the `reader-report` label instead, opened every hour by
`pnpm run report:issues` in
[`reader-reports.yml`](./.github/workflows/reader-reports.yml): the word, the
reading, the option and whether a note is there, never the note
([#631](https://github.com/povlabs/lexema/issues/631),
[docs/DEPLOY.md](./docs/DEPLOY.md#reader-report-issues)).

### Make English meanings

Each Italian sense may carry a short English meaning beside its definition
([ADR 0035](./.decisions/0035-lexema-writes-english-meanings-per-sense.md),
[#933](https://github.com/povlabs/lexema/issues/933),
[src/englishMeaning/](./src/englishMeaning)). A model makes them offline,
through the Message Batches API; no Worker or `web/` code calls a model.

```sh
pnpm run meanings:batch plan --spot-check
pnpm run meanings:batch submit --spot-check
pnpm run meanings:batch collect <batch-id>
```

`plan` reads the senses of the named words, or of the twelve spot-check
queries with `--spot-check`, and prints what a run would send, sending nothing.
A sense gets no request when its record already has English placed for it
(translation placement, [#928](https://github.com/povlabs/lexema/issues/928)),
when it is a form-of sense, or when `english_meaning` already holds a meaning
for its definition text. `submit` sends one batch on `claude-sonnet-5-5` and
keeps its manifest in `.data/english-meanings/` (`--out` names another
directory). It needs `ANTHROPIC_API_KEY`, and refuses a run of more than 500
requests: a run over every sense is a separate decision. `collect` waits for
the batch to end, keeps its raw results beside the manifest, writes each
meaning to `english_meaning` in one transaction, and prints a Markdown report
of every sense with the tokens used and their cost at batch prices. A reply
that picks English the page does not list is refused and stored as nothing.

All three read the local D1 in `SEED_STATE` (default `.data/seed-state`); a
remote D1 is refused. A dictionary seeded before the table needs
`pnpm run update:upgrade` first, and a re-seed drops the stored meanings.

#### Copy English from English Wiktionary

Before any agent is asked, a sense with no source English may take a *copied*
meaning from a pinned Kaikki extract of English Wiktionary's Italian entries
([ADR 0038](./.decisions/0038-kaikki-enwiktionary-fills-english-meanings.md),
[src/englishMeaning/enwiktionaryMeaning.ts](./src/englishMeaning/enwiktionaryMeaning.ts)).
No model is called.

```sh
pnpm run meanings:copy plan --all --out .data/english-meanings
pnpm run meanings:copy write andare sale
```

Rule `enwiktionary-meaning/v2` matches a word-and-POS group by exact spelling
and part of speech and copies only tiers A (one sense each side) and B2 (equal
counts, each pair corroborated by a shared word of four or more letters, and no crossed pairing sharing more words); every
other sense is left to the agent with the extract's cleaned glosses as
candidates, or with none when the extract has no real entry. `plan` prints the
counts per tier and, with `--out`, keeps each sense's plan as
`copy-plan.jsonl`; `write` also stores each copy in `english_meaning` with
origin `copied`, the rule version, the extract's SHA-256 and the en.wiktionary
page URL with its `#Italian` anchor, and no model, prompt or batch. The extract is read only from its
archive in `povlabs/lexema-data`, `source/enwiktionary-it-f112deb9.jsonl.gz`,
fetched into `.data/source/` on first use and held to `ENWIKTIONARY_EXTRACT`
([enwiktionaryExtract.ts](./src/englishMeaning/enwiktionaryExtract.ts)), never
from kaikki.org; `--extract` names another copy, held to the same pin. `--all`
reads the whole extract, about 3 GB of memory.

#### Ingest the agent's answers

The senses the copy plan leaves to the agent are answered by a runner on a
free subscription, outside the repo (T3 `opencode` threads, kept as
ticket-folder scripts); `meanings:ingest` only stores its answers. No model is
called.

```sh
pnpm run meanings:ingest plan --answers answers.jsonl --plan .data/english-meanings/copy-plan.jsonl
pnpm run meanings:ingest write --answers answers.jsonl --plan .data/english-meanings/copy-plan.jsonl
```

The answers file is JSON Lines, one object per sense key: `headword`,
`definitionSha256`, `origin` (`picked` or `written`), `english`, `model`,
`promptVersion`, `generatedAt` (ISO-8601 UTC) and `runId`, the runner's
thread id, which the row keeps as its `batch_id`. Both commands validate
every row against the plan and the local dictionary and print the counts and
each refused row: a row is refused unless it is shaped, its text can be
written unchanged (a lone surrogate or a NUL is refused with its line), its
key is one the plan sent to the agent and still a sense on the local page, a
pick names one of the page's unplaced English translations or one of the
plan's extract candidates, its prompt version is the current one and its
time is not in the future; a key already held is skipped, never
overwritten, and the first valid answer of a key is the one row. `write`
then stores the valid rows in `english_meaning` in one transaction, keeping
the SQL under `.data/english-meanings` (`--out` names another directory),
each run a file it alone created, and its success line counts the rows the
write itself inserted. Both read and write only the local D1 in
`SEED_STATE` (default `.data/seed-state`); a remote D1 is refused, and a
dictionary seeded before the table needs `pnpm run update:upgrade` first.

#### Load the committed meanings

The filled meanings are committed as a snapshot,
[`english-meanings/english-meanings.jsonl`](english-meanings/english-meanings.jsonl):
one `english_meaning` row per line, its 11 columns in schema order, ordered
by headword then definition hash. Its credit is
[`english-meanings/ATTRIBUTION.md`](english-meanings/ATTRIBUTION.md).
`load:english-meanings` writes it into the local D1 in `SEED_STATE` (default
`.data/seed-state`) only; with `SEED_REMOTE` set it refuses before reading or
writing anything. The command itself writes only a local D1. Production gets
the snapshot from the dictionary deploy, which plans a `load:english-meanings`
declaration (`dictionary-changes/`) with the same planner
(`planEnglishMeanings`) after its upgrade step.

```sh
pnpm run load:english-meanings --plan-only
pnpm run load:english-meanings
```

The rows the D1 does not hold yet go into one SQL file under
`.data/english-meanings` (`--out` names another directory), as INSERTs each
within D1's statement limit, run as one transaction. A key already held keeps
its row; one that differs from the snapshot is kept and named. The rows are
then read back and compared with the snapshot, column by column, so a second
load writes nothing. `--plan-only` prints the counts as JSON and keeps the SQL
file without writing to the database. A snapshot value holding a NUL or
`BEGIN TRANSACTION` is refused, as is a dictionary whose table needs
`pnpm run update:upgrade` first.

### Look at a pull request's Preview

Each pull request's branch gets a Preview with all three sites, and one comment
on the pull request names their URLs at its head
([docs/DEPLOY.md](./docs/DEPLOY.md#the-preview-comment)). The `preview smoke`
check at that head says whether they answer
([docs/DEPLOY.md](./docs/DEPLOY.md#the-preview-smoke)). Fabrika's
`review-ui render` reads the comment and captures one site per run, named with
`--app`:

```sh
fabrika review-ui render --pr <n> --app web --surface '/?q=andare'
fabrika review-ui render --pr <n> --app developers --surface /docs
fabrika review-ui render --pr <n> --app api --surface /v1/lookup
```

### Sign in on a Preview

A Preview's developer site, `<name>.developers-preview.lexema.fyi`
([ADR 0018](./.decisions/0018-previews-on-workers-builds.md)), has one more
button on `/sign-in`: *Sign in as test developer*. It posts to
`/sign-in/test-developer`, which signs in one fixed account, the test
developer, in that Preview's own `APP_DB` and goes to `/dashboard`
([web/worker/developers/testSignIn.ts](./web/worker/developers/testSignIn.ts),
[src/accounts/testDeveloper.ts](./src/accounts/testDeveloper.ts)
([#245](https://github.com/povlabs/lexema/issues/245))). It needs no provider
and no credential, only the `BETTER_AUTH_SECRET` the preview command sets on
the Preview ([DEPLOY.md](./docs/DEPLOY.md)). On the `production` and `local`
stages, and on every other host, the route is a 404 and the page has no
button.

A reviewer captures the signed-in dashboard with:

```sh
fabrika review-ui render --pr <n> --app developers --out signed-in --surface /sign-in \
  --interact '/sign-in#signed-in=click:role=button[name="Sign in as test developer"];expect:role=heading[name="Dashboard"]'
```

### Change the database schema

There are two databases, each with its own schema and its own Worker binding
([ADR 0017](./.decisions/0017-better-auth-and-drizzle-own-accounts.md),
[ADR 0018](./.decisions/0018-previews-on-workers-builds.md)):

- **The dictionary**, bound as `DB`, is raw SQL in
  [src/db/schema.sql](./src/db/schema.sql): the release tables, plus
  `claim_review`, which cascades from `source_record`, and `feed_release` and
  `applied_change`, which record the changes applied from a later release
  ([docs/UPDATES.md](./docs/UPDATES.md)). Lookups read the view
  `served_release` over them, so a local dictionary seeded before
  [#18](https://github.com/povlabs/lexema/issues/18) needs
  `pnpm run update:upgrade` once, or a fresh seed; it reads them out of
  `schema.sql` (`src/update/masterUpgrade.ts`). Lookups serve a dictionary
  without the page-entry tables
  ([docs/PAGE_ENTRIES.md](./docs/PAGE_ENTRIES.md#a-dictionary-without-the-tables)). Any other
  change to `schema.sql` needs a reseed or an update of its own. Code only reads it:
  [src/lookup/database.ts](./src/lookup/database.ts) hands it out as a
  `LookupDatabase`, whose one method takes a single `SELECT`, so a write does
  not type-check and is refused again at run time
  ([test/dictionaryReadOnly.test.ts](./test/dictionaryReadOnly.test.ts)).
- **The app database**, bound as `APP_DB`, holds the app tables
  (`developer_account`, `provider_identity`, `developer_session`,
  `verification`, `api_key`, `api_key_minute`, `api_key_usage`,
  `reader_report`, `report_opening`, `subscription`, `enterprise_plan`,
  `plan_notice`, `suspension_card_block`),
  defined in Drizzle in
  [src/db/app/schema.ts](./src/db/app/schema.ts). The first four are
  better-auth's, generated with `pnpm dlx auth@1.7.6 generate --adapter drizzle
  --dialect sqlite` and brought in under Lexema's table and column names. Their
  migrations are generated by drizzle-kit into
  [src/db/app/migrations/](./src/db/app/migrations), and the generated SQL is
  committed. `subscription` and `developer_account.stripe_customer_id` are
  the Stripe plugin's (`@better-auth/stripe`), brought in the same way.
  Every read and write of them goes through Drizzle: better-auth's
  adapter, Lexema's own key, usage and account code in
  [src/api/](./src/api) and [src/accounts/](./src/accounts), and the report
  store in [web/lib/dictionary/report.ts](./web/lib/dictionary/report.ts).

To change an app table, edit `src/db/app/schema.ts`, then write its migration:

```sh
pnpm run db:generate --name <what-changed>
```

Commit the new SQL file and the updated `meta/` beside it. Drizzle cannot
declare `STRICT`, so add it by hand to any table a migration creates, as the
first migration does. `pnpm exec drizzle-kit generate` on an unchanged schema
writes nothing, so a new file means the schema moved. A new table, or a new
`CHECK`, needs a valid row in
[src/db/app/sampleRows.ts](./src/db/app/sampleRows.ts) that runs it; the
typecheck fails on a table with none. `pnpm run db:check-d1` writes those rows
to a throwaway local D1, as the `d1` job of
[ci.yml](./.github/workflows/ci.yml) does.

`pnpm run seed:dev` loads `schema.sql` into the local `DB` and applies every
app migration to the local `APP_DB` with `wrangler d1 migrations apply
lexema-app`, which reads them through `migrations_dir` in
[web/wrangler.jsonc](./web/wrangler.jsonc) and records which ran. A local
database seeded before
[#240](https://github.com/povlabs/lexema/issues/240) has no `APP_DB`: seed again,
or, to keep its dictionary, build the app database alone from `web/`, with
`--persist-to` naming the state:

```sh
pnpm exec wrangler d1 migrations apply lexema-app --local --persist-to ../.data/seed-state
```

Either way the app database starts empty: accounts, keys and reports in the old
state are not carried over, so sign in and make keys again. Later app
migrations apply the same way, one command, keeping what is there.

A test that needs the app database builds it through `applyAppMigrations` in
[src/db/app/migrations.ts](./src/db/app/migrations.ts), and its dictionary
separately from `schema.sql` ([test/databases.ts](./test/databases.ts)).
[test/appSchema.test.ts](./test/appSchema.test.ts) holds the key tables and
`report_opening` to the shape they had in `schema.sql`, `reader_report` to that
shape plus the five columns #12 added (`line_no`, `line_sha256`, `outcome`,
`reviewed_at`, `reviewed_by`), and better-auth's tables to their columns, and
Drizzle queries run under `node --test`
through [src/db/app/nodeSqlite.ts](./src/db/app/nodeSqlite.ts), which drives
`node:sqlite` with `drizzle-orm/sqlite-proxy`.

### Run agents with Fabrika

The repository pins `@kampus/fabrika-cli` as a root devDependency, through the
catalog in [pnpm-workspace.yaml](./pnpm-workspace.yaml). `pnpm exec fabrika`
runs that pinned copy. Agents call `fabrika` from PATH, the global install
(`pnpm add -g @kampus/fabrika-cli`), and that copy hands every call to the
pinned one in `node_modules`, so both run the same version. The
[secrets](./.github/workflows/secrets.yml) workflow and the `validate the ADR
corpus` job of [ci.yml](./.github/workflows/ci.yml) install dependencies and run
`pnpm exec fabrika` too, so CI runs that version as well. `secrets` runs on every
pull request and every merge queue entry; `validate the ADR corpus` runs only when
its paths change, and a change to the pinned version is one of them
([CI gates](#ci-gates)). To move the version, change the catalog entry and run
`pnpm install`.

The committed Claude Code settings live in
[.claude/settings.json](./.claude/settings.json). They turn on the Fabrika
plugin and allow `fabrika build` and `fabrika lane` commands without a prompt.
They set no hooks
([#344](https://github.com/povlabs/lexema/issues/344#issuecomment-5929722588)).
Your own settings go in `.claude/settings.local.json`, which Git ignores.

A park must name its cause. [.fabrika.jsonc](./.fabrika.jsonc) sets
`parkCause.uncaused` to `refuse`, so a `BLOCKED` without `--cause` is
refused with exit 52 and never lands on the lane. It sets
`parkCause.driverRouted` to `clear`, so `fabrika recipe unpark` clears a
park whose cause is the driver's without asking Huey
([#350](https://github.com/povlabs/lexema/issues/350)). `fabrika lane
report --help` lists the causes.

### Git hooks and new worktrees

`pnpm install` in the main checkout installs the git hooks through lefthook
([lefthook.yml](./lefthook.yml), [ADR 0022](./.decisions/0022-lefthook-sets-up-agent-worktrees.md)).
After that, `git worktree add` sets the new tree up by itself: it links
the main checkout's source cache, `.data/source/`, so no tree fetches a file
another already fetched, and runs
`pnpm install --frozen-lockfile`. A branch switch runs nothing.

## Stack

| Layer | Choice | What it does for Lexema |
|---|---|---|
| Source data | Kaikki/Wiktextract `it-extract.jsonl.gz` | The lexical source of truth. Streamed one record at a time, filtered on `lang_code == "it"`, never loaded whole and never edited. |
| Serving | Cloudflare Worker + D1 + R2 | The Worker reads a D1 projection; R2 keeps the immutable source release. The importer runs offline and never inside a request ([ADR 0004](./.decisions/0004-cloudflare-workers-d1-vinext.md)). |
| Rendering | React via vinext | Cloudflare's Next.js-compatible framework on Vite, pinned exactly ([ADR 0004](./.decisions/0004-cloudflare-workers-d1-vinext.md)). |
| Styling | Tailwind v4 over role tokens, Base UI for interactive parts | Utility classes in the markup; the nine colour roles are declared once in `web/app/globals.css` and named by [the manifest](./design-system-manifest.md). Base UI supplies behaviour for a part that needs client state ([ADR 0010](./.decisions/0010-base-ui-and-tailwind-style-the-page.md)). |
| Language | TypeScript, strict, `NodeNext` | `tsx` runs the CLI and the tests; there is no build step. |
| Tests | `node:test` through `tsx` | Unit tests run without the dataset; one integration test streams it. |
| App tables | Drizzle ORM + drizzle-kit | The developer app's tables and their migrations, pinned exactly; the dictionary stays raw SQL ([ADR 0017](./.decisions/0017-better-auth-and-drizzle-own-accounts.md)). |
| Sign-in | better-auth + its Drizzle adapter | Google and GitHub sign-in, account linking and sessions on the developer site, pinned exactly, wired by hand in [src/accounts/auth.ts](./src/accounts/auth.ts); keys, account deletion and the CSRF token stay Lexema's ([ADR 0017](./.decisions/0017-better-auth-and-drizzle-own-accounts.md)). |
| Billing | `@better-auth/stripe` + `stripe` | Stripe Checkout, the billing portal and the `subscription` rows on better-auth, pinned exactly; the plan catalogue, plan states and Enterprise stay Lexema's in [src/billing/](./src/billing) ([#161](https://github.com/povlabs/lexema/issues/161)). |
| Package manager | pnpm 10 | `pnpm-lock.yaml` is the only lockfile, and every version sits in the workspace catalog ([ADR 0002](./.decisions/0002-pnpm-is-the-package-manager.md)). |

## Layout

```
src/
├── accounts/       # developer accounts, sign-in, and suspension; `pnpm run account`
├── api/            # API keys, call counts and per-key counters; `pnpm run api-key`
├── bench/          # the exact-lookup benchmark and its synthetic corpus; `pnpm run bench:lookup`; tap/ holds the tap's test set (tools in web/bench/tap/)
├── billing/        # plans, plan states and the Enterprise plan; `pnpm run plan`
├── cli.ts          # `pnpm run validate` — streams the file, writes the report
├── core/           # dataset-independent: record types, candidate resolver, report
├── englishMeaning/ # English meanings per sense (ADR 0035), made offline in batch; `pnpm run meanings:batch`
├── db/             # the dictionary schema and lookup queries as SQL; app/ holds the Drizzle app tables
├── deploy/         # the dictionary deploy run CI makes after a merge to main, and its plan-only entry; `pnpm run deploy:dictionary`; a Preview's dictionary slice, `pnpm run preview:slice`
├── import/         # the streaming importer, the SQL export and the dev seed
├── italian/        # the Italian adapter: normalize, tags, articles, examples
├── log/            # the Worker's log: every line names its request id
├── lookup/         # exact surface lookup over the master: a release and the changes applied to it
├── names/          # Wikidata name entries (ADR 0032): the categories, the snapshot; `pnpm run names:fetch`, `pnpm run load:names`
├── readerReport/   # readers' reports as a person reviews them; `pnpm run report`, and `report:issues` for production's
├── release/        # the monthly release CI runs: a new kaikki release stored, its facts added, a pull request opened; `pnpm run release:monthly`
├── source/         # gzip JSONL streaming and provenance refs
├── tagger/         # the bakkal Italian part-of-speech tagger, ported from lisvo, and its model (CC BY-SA 4.0)
├── tap/            # `/v1/tap`'s sentence, span and R0 ranking (docs/TAP.md)
├── update/         # a later release against the master; `pnpm run update:auto`, with optional `update:diff`, `update:select`, `update:apply`
└── wikidataWords/  # Wikidata words (ADR 0033): the lexeme dump, the category table, the snapshot; `pnpm run wikidata-words:snapshot`, `pnpm run load:wikidata-words`
web/                # the @lexema/web workspace: the Worker and the search page
test/               # unit tests, plus the dataset-backed adapter test
names/              # the committed Wikidata snapshot, `wikidata-names.jsonl` (docs/RUN_AN_IMPORT.md)
english-meanings/   # the committed English meanings snapshot, `english-meanings.jsonl`, and its `ATTRIBUTION.md`; `pnpm run load:english-meanings`
wikidata-words/     # the committed Wikidata word snapshot, `wikidata-words.jsonl`, and the words it is taken for, `words.txt` (docs/RUN_AN_IMPORT.md)
fixtures/           # the checked forms and the local release metadata
docs/               # how the importer, the lookup and the page work
reports/            # dated findings and measurements
.decisions/         # the rulings
```

## Current state

GitHub milestones and issues are the source of truth for scope, tasks, and
completion checks. There is no Markdown backlog. The current goal is a working
Italian search website before complete dictionary cleanup; the milestone
descriptions hold the scope, and nothing in them is approval to publish.

The importer, the lookup and the search page run locally against a development
seed. The Worker is deployed with no database, and no release has been
published to it. Beneath them the
code is still an experimental validation spike. Passing its tests establishes
that the adapter reads the file as described, not that the dictionary is
accurate or complete. The API-first plan it was written against is superseded by the
website-first approach; [the original specification](./docs/LEXEMA_SPEC.md) is
kept as history, and none of the existing code is accepted as correct without
fresh review.

Three dataset limits are already measured, in [reports/](./reports/): the `casa`
entry loses its house definitions, embedded verb forms carry no mood tag, and the
`studente` verb claim is disputed upstream. The first is partly repaired: the seed
recovers dropped definitions from the raw Wiktionary pages, so `casa` shows its
seven. With the dump the archive was built from in the source cache
(`.data/source/itwiktionary-20260701-pages-articles.xml.bz2`, gitignored,
fetched from `povlabs/lexema-data`), that covers every word, and `pnpm run measure:recovery`
counts the loss exactly ([the measurement](./reports/2026-09-23-recovered-definitions-full-release.md));
without it, the seed reads the pages committed under `fixtures/`
([the development seed](./docs/DEV_SEED.md)). Losses with no structural mark are
not repaired. About fifty records are another language's entry tagged Italian;
`pnpm run measure:section-language` counts them over the same dump
([the measurement](./reports/2026-10-01-non-italian-sections.md)), and nothing
filters them yet. How the whole release reads past those, field by field and on
a hand-labelled sample, is in
[the quality measurement](./reports/2026-10-01-dictionary-quality.md);
`pnpm run measure:quality` re-runs it. Source identity, licensing, and
attribution need review before any dictionary content is redistributed; local
development is the only access until that lands.

## CI gates

Every workflow runs on GitHub-hosted `ubuntu-latest` runners
([docs/DEPLOY.md](./docs/DEPLOY.md#ci-runners)). In `ci.yml`, `secrets.yml` and
`dictionary-plan.yml`, a newer push to a
pull request cancels that pull request's runs still in progress, and a run on
`main` is never cancelled. `preview-marker.yml`, the monthly release, and the
deploy's `deploy` and `plan` jobs never cancel a run in progress: a newer one
waits for it to end. The "Runs on" column says which changes start a run.

`ci.yml` runs on every pull request, every merge queue entry and every push to
`main`. Its `changes` job reads which files the change touches, from the pull
request's base to its head, from the queue entry's base to its head, or from the
previous `main` commit, and starts only the gated jobs those files need. When it
cannot read that range it starts them all. Its `ci-required` job always runs: it
fails when `changes` failed or when a job the change needed did not succeed, and
passes when every needed job passed and the rest were skipped. So it reports on a
Markdown-only pull request too, and the merge queue can require it
([pattern](./.patterns/repo-wide-gates-run-on-main.md)). On a merge queue entry it
also fails while the pull request carries `ready-for:human`, which holds it for
Huey until he removes the label and queues it again
([ADR 0006](./.decisions/0006-codex-review-is-the-merge-gate.md)). The rows below give each
gated job's paths.

| Workflow | Runs on | Fails when |
|---|---|---|
| [ci.yml](./.github/workflows/ci.yml) `check`, `test-web` | a change to any file but Markdown (`docs/DEPLOY.md` and `docs/UPDATE_THE_DICTIONARY.md` still count, since a unit test reads them) | `check`: the root typecheck, a root unit test (`test:root`), or the `@lexema/web` typecheck fails; `test-web`: a web unit test (`test:web`) fails |
| [ci.yml](./.github/workflows/ci.yml) `d1` | a change to `src/db/` or any source the seed, the sample-row check or the key CLI imports (`src/import/`, `src/source/`, `src/italian/`, `src/lookup/`, `src/names/`, `src/wikidataWords/`, `src/billing/`, `src/api/`, `src/core/`, `src/commandLine.ts`), `fixtures/`, `drizzle.config.ts`, `web/wrangler.jsonc`, `.nvmrc`, the dependencies (`package.json`, `web/package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`), or `ci.yml` | local D1 refuses a statement of `pnpm run seed:dev`, a sample row of `pnpm run db:check-d1` or writing one API key, or an app table has no sample row |
| [ci.yml](./.github/workflows/ci.yml) `validate the ADR corpus` | a change to `.decisions/`, `ci.yml`, `.fabrika.jsonc` or `pnpm-workspace.yaml` | two records share an ADR id, or a filename disagrees with its frontmatter |
| [ci.yml](./.github/workflows/ci.yml) `ci-required` | every pull request, merge queue entry and push to `main`; it gates `check`, `test-web`, `d1` and `validate the ADR corpus` | `changes` failed, or a job the change needed failed, was cancelled or was skipped; on a merge queue entry also when the pull request carries `ready-for:human`, or its head ref or labels cannot be read ([ADR 0006](./.decisions/0006-codex-review-is-the-merge-gate.md)) |
| [secrets.yml](./.github/workflows/secrets.yml) | every pull request and merge queue entry | a changed file carries a secret (gitleaks), or a changed doc or shell file carries a machine-local path (leak-guard) |
| [dictionary-deploy.yml](./.github/workflows/dictionary-deploy.yml) | every push to `main`, and by hand for its plan-only `plan` job; on a push, its `gate` job fast-forwards `production` by itself when `production..main` changes nothing under `dictionary-changes/`, and starts the `deploy` job otherwise | on a push to `main`: a change declaration's archive or dump fails its checksum, its plan differs from the declared counts or crosses a hard limit, its write does not read back, or a word of the fixed list is not found; `production` then stays where it is ([docs/DEPLOY.md](./docs/DEPLOY.md#the-dictionary-deploy)) |
| [dictionary-plan.yml](./.github/workflows/dictionary-plan.yml) | a pull request whose diff changes `dictionary-changes/`, when it is opened, reopened or pushed to. On a push that changes nothing there, the run still starts, and its plan steps skip when the plan on the previous head concluded success | on a pull request that adds a change declaration: the first one's plan, with the pull request's code, differs from its `expected` or has none, or crosses a hard limit, or the pull request adds a later declaration the plan cannot count. It prints the declaration with the plan's counts ([docs/DEPLOY.md](./docs/DEPLOY.md#the-pull-request-plan-check)) |
| [dictionary-release.yml](./.github/workflows/dictionary-release.yml) | monthly, or by hand | monthly: kaikki's build log names no dump, kaikki rebuilt while the archive was read, the dump is not what Wikimedia lists, a file in `povlabs/lexema-data` holds other bytes, or the plan-only run or the pull request fails; with no new release it opens nothing ([docs/DEPLOY.md](./docs/DEPLOY.md#the-monthly-release)) |
| [preview-marker.yml](./.github/workflows/preview-marker.yml) | every completed check run; a runner starts only for a successful `Workers Builds: lexema-web` build of a branch other than `main` or `production` | its `preview smoke` check, at a pull request's head: one of the six known words does not resolve on the Preview, the developer site or the API does not answer, a site does not serve `/favicon.ico` or `/apple-touch-icon.png` with its image type, or a response lacks `X-Robots-Tag: noindex` |
