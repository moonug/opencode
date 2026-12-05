# Standalone OpenCode2 Installation Work

Completed 2026-10-28. These are installation/check helpers, not runtime dependencies.
The normal command is `opencode2`; its installed shell launcher directly executes
the versioned native binary. User-facing layout and recovery notes are in
`../../.local/share/opencode2/README.md` relative to the project CWD.

## Outcome

- Installed binary version: `2.1.4+moonug.plugins.2`.
- Active packaging revision: `standalone.1`, selected through the installation's `current` symlink.
- Binary, plugin source, assets and module closure copied into the release; no development checkout or standalone Bun executable is needed to launch it.
- Corrected Ensemble's escaping imports, data location and dependency on an existing main OpenCode configuration directory. Existing release candidates and frozen source snapshots were not rewritten.
- Converted auto-permissions' type-only development imports to public package types in the installation copy.
- Preserved one session, sixteen messages, twelve credentials and client state. SQLite integrity checks and byte comparisons passed; the original profile was not modified.
- Stopped only the verified idle daily client. Its Claude peer, the main OpenCode and the NIX pilot were not stopped.
- Kept a non-executable backup of the previous launcher under the installation's `backups` directory.

## Verification

The native server and all seven server plugins passed with reads of the entire
development directory tree denied. Actual compiled TUI probes verified the three
external TUI modules (Planning, Ensemble, auto-permissions); Ponytail is server-only.
The final revision passed with no main OpenCode config directory in its test HOME.
The migrated real profile was checked with model calls and external network disabled.

The installed command's `--version` passed with PATH restricted to `/usr/bin:/bin`,
from an unrelated working directory, and under a sandbox denying development-file
reads and all outbound network access. Installation helper typecheck passed.

Final TUI evidence is in the uniquely named temporary fixture
`install-ui-probe-_1ny1bq5`; its result reports exit 0, and the harness asserts all
seven server and three TUI rows have active local status. Permanent installation
manifests and migration evidence are stored beside the installed runtime.

## Limits

No live Luna reviewer request or new external MCP test was performed. All six MCP
definitions remain disabled. Source artifacts were retained; cleanup is a separate
operation. Never rerun the migration over existing destinations, or run the real-profile
check while an installed client is using that database.

## V1 History Import

Activated on 2026-10-29 (local time), using a consistent SQLite snapshot with
7,829 legacy sessions. The original V1 database was opened read-only. A first,
uncompleted backup was created as `source.db`; it was not a usable backup. The
valid `source-pinned.db` passed SQLite `quick_check`.

Large database snapshots and conversion candidates from the initial import were
removed on 2026-10-31 after the later incremental snapshot was created. The audit
reports remain under `../../.local/share/opencode2/backups/history-v1-20261029/`
relative to the project CWD: `conversion.json`, `transfer.json`, `losses.json`,
and `activation.json`. The old pre-activation database is no longer available;
the live V2 database has since changed and must not be rolled back to that state.

- Rebuilt stale V2 projections only in a disposable snapshot copy, using the installed native converter.
- Imported all 7,829 sessions, parents first, through native foreground HTTP servers with isolated configuration and external networking disabled.
- Compared every exported/imported transcript and preserved metadata, including parent IDs and original directories.
- Preserved the existing V2 session, its 33 messages, and 12 credentials without changes.
- Compared all live V2 tables with the pre-import backup before replacing the database; newer data would have blocked activation.
- Final installed database: 7,830 sessions, 353,842 messages, 12 credentials; zero foreign-key errors, execution claims, or queued inputs.
- The client had already closed before activation; no other OpenCode or Claude process was stopped.
- The installed binary passed a real 13,000-message import and duplicate-ID rejection fixture; helper typecheck passed.

### Fidelity Limits

This is a one-time native migration, not a byte-for-byte conversion or ongoing sync.
The converter reported 1,274 invalid messages and 1,998 invalid parts; those rows
remain in V1 and the full snapshot but were not converted. Native transfer also
excluded 70 unfinished assistant messages. Other native transformations include
compaction pairing, synthetic-message splitting, omission of subtask wrappers,
and placeholders for attachments not embedded as data URLs. Filesystem attachment
and snapshot repositories were not copied. Existing model/agent selections are
preserved, but their present-day execution compatibility was not tested.

Sessions or messages added to V1 after the snapshot were not part of this initial import.
No model requests or post-activation interactive TUI test were performed during the
2026-10-29 import.
Do not rerun the no-clobber history preparation, transfer, or activation commands
over these completed artifacts.

### Incremental V2 Reconciliation

Activated on 2026-10-31 after capturing a fresh V2 snapshot with OpenCode2 stopped.
Imported 420 additional sessions and 12,013 messages, merged 20 continued sessions,
replaced 20 migration notices, and omitted five unsettled assistant messages. The
active database contains 8,251 sessions, 372,736 messages and 14 credentials; SQLite
`quick_check` passed, foreign-key violations are zero, and inbox/suspended counts are
zero. No post-activation interactive TUI or model request was performed.

The refreshed source snapshot, converted copy, baseline, candidate, activation backup
and JSON reports remain under `../../.local/share/opencode2/backups/history-v1-incremental-20261031/`
relative to the project CWD. The pre-refresh baseline and candidate were removed after
activation. The 2026-10-29 audit reports remain under
`../../.local/share/opencode2/backups/history-v1-20261029/`.
