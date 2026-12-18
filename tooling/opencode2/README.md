# opencode2 upgrade tooling

Recorded upgrade steps for the local opencode2 installation. Shared primitives live in `lib/`; each step in `migrations/<id>/` pins only what differs: versions, upstream commit, build checkout, database migrations, plugin policy and user-facing text.

## Layout

- `main.ts` - reads the installed state and dispatches one recorded step.
- `lib/` - inventory, fingerprints, operation journal, pair/rolling switch and restore, the replay flow and the per-step CLI.
- `migrations/220|221|241|242|243|251|252|253|254|255|256/` - step descriptors, `prepare.ts`, `check.ts`, runbooks and plugin patch. Every step also runs standalone: `bun migrations/241/index.ts --stage`.
- `install/launcher.sh` - the shell launcher fixture checked by the step 221 test.

## State model

`~/.local/share/opencode2/current` points at a release directory. `status` reads `releases/<version>/manifest.json` and looks up the recorded step whose `from` equals that version.

```sh
bun main.ts                 # status: installed version, next step, recorded chain
bun main.ts --stage         # stage the next recorded step
bun main.ts --verify        # run its isolated checks and seal the release
bun main.ts --rehearse      # rehearse on copies, including the rollback drill
bun main.ts --activate      # pair activation: switch current and the database pair (all processes stopped)
bun main.ts --activate-rolling # rolling activation: online backup/verify, in-place migrations, symlink swap
bun main.ts --rollback      # restore the pair (pair mode) or the release symlink (rolling mode)
bun main.ts --upgrade       # stage, verify, rehearse and activate every pending step
```

Operation records keep their historical names (`upgrade-220.json`, `upgrade-221.json`, `upgrade-241.json`), so existing state is read without migration. Each step refuses to run while an earlier operation is not terminal.

## Recorded chain

```
2.1.4+moonug.plugins.2-standalone.1
  -> 2.2.0+moonug.plugins.1      (220)
  -> 2.2.1+moonug.plugins.1      (221)
  -> 2.2.1+moonug.effect-stack.1 (241)
  -> 2.4.1+moonug.effect-stack.1 (241)
  -> 2.4.1+moonug.effect-stack.2 (242)
  -> 2.4.1+moonug.effect-stack.3 (243)
  -> 2.5.1+moonug.1              (251)
  -> 2.5.1+moonug.2              (252)
  -> 2.5.1+moonug.3              (253)
  -> 2.5.1+moonug.4              (254)
  -> 2.5.1+moonug.5              (255)
  -> 2.5.1+moonug.6              (256)
```

The jump between the two 2.2.1 releases covers local re-seals (`plugins.2` through `plugins.5`, `state-hash`, `cpu-cache`, `plugin-symlink`, `session-reconnect`, `agent-strings`) that were built by hand and have no recoverable checkout. They are not recorded as steps: on such a version `status` reports it as outside the recorded chain instead of guessing.

## Activation modes

- `pair` (default) backs up and swaps the database together with the release, so every opencode2 process must be stopped.
- `release` is for schema-neutral steps: it swaps only the `current` symlink and leaves the database alone. Live sessions keep running on the previous release, and new launches use the new one. Activation refuses to run when the live schema differs from the schema the candidate creates on a fresh database.
- `rolling` backs up the live database online, dry-runs and verifies the migration SQL on a copy, then briefly takes `migration.lock`, applies the missing migrations in place and swaps the `current` symlink. Baseline `.2/.3` processes keep running on the old release; new launches use the new one. Preflight refuses legacy `blobs`, `artifact:item:*` keys, enabled `artifacts`/`media_blob`/`all_flags`, and unknown database-holder releases or flags. Partial migration failures stay resumable from the missing journal IDs; a rolling rollback swaps the symlink back without restoring the schema, and the `before.db` backup is kept for a full offline restore.

Steps 242, 243, 252, 253, 254, 255 and 256 use `release` activation; step 251 (2.5.1 jump with 11 database migrations) uses `rolling` with pair activation as fallback. Earlier steps stay on `pair`.

## Prepare and verify

The tooling never points at a checkout on its own. Set `OPENCODE2_SOURCE_<id>` to the sources the release was built from:

| Variable | Used by |
| --- | --- |
| `OPENCODE2_SOURCE_214` | step 220 prepare and the 2.4.1 runbook |
| `OPENCODE2_SOURCE_220` | step 220 build checkout |
| `OPENCODE2_SOURCE_221` | step 221 build checkout |
| `OPENCODE2_SOURCE_241` | step 241 build checkout, and the client used by the 220/221/241 checks |
| `OPENCODE2_SOURCE_242` | step 242 prepare and check |
| `OPENCODE2_SOURCE_251` | step 251 prepare, check and activation |
| `OPENCODE2_SOURCE_252` | step 252 prepare, check and activation |
| `OPENCODE2_SOURCE_253` | step 253 prepare, check and activation |
| `OPENCODE2_SOURCE_254` | step 254 prepare, check and activation |
| `OPENCODE2_SOURCE_255` | step 255 prepare, check and activation |
| `OPENCODE2_SOURCE_256` | step 256 prepare, check and activation |

Each step expects artifacts in its build checkout before `--stage`:

- `<host>/.cache/upgrade-<id>/baseline.json` and `plugins/`, written by `migrations/<id>/prepare.ts`;
- `<host>/.cache/upgrade-<id>/build/cli-darwin-arm64`, the compiled host.

`prepare.ts` is manual: it asserts the installed payload, the build checkout HEAD and the baseline database journal. The 2.2.0 checkout no longer exists locally, so step 220 can only be replayed after restoring it. `status` and `--rollback` need no checkout at all.

Every step pins its own `check.ts`. Steps 220 and 241 verify against the 2.4.1 checkout; step 221 uses the 2.4.1 client as well because its original checkout no longer has a working `effect` link. Historical steps cannot be re-run without reconstructing those releases.

## Verification

```sh
bun test
../../node_modules/.bin/tsc -p .
```

The 2.2.0 schema test is skipped when `OPENCODE2_SOURCE_220` is unset.
