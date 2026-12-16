# SQLite Driver Trial — A2

Status: **provisional**. `node:sqlite` is the current Store candidate; the production choice remains open until the Linux Sandbox Spike and release acceptance.

## Environment

- Ubuntu 26.04.1 LTS on WSL 2, kernel `6.18.58.1-microsoft-standard-WSL2`, x86_64.
- Node.js `v26.13.0`, npm `11.20.0`.
- `node:sqlite` uses SQLite `3.54.0`.
- Candidate `better-sqlite3@13.2.0` uses SQLite `3.54.1`. Installing its published package in a clean Linux-only scratch directory succeeded in about 0.5 seconds and did not invoke a native compile on this host. This only verifies this x64 host and package version.

The comparison script is [sqlite-driver-comparison.mjs](../../apps/gateway/scripts/sqlite-driver-comparison.mjs). It measures five iterations of 26-table transactional DDL, a 20,000-row synchronous write transaction, an online backup through a separate read-only source connection while the single writer adds 100 rows, close/reopen persistence, and a bounded 100 ms writer-lock wait. It separately measures one event-loop delay sample during 30,000 synchronous writes. Results are medians where multiple iterations were run. The fixture is synthetic and small; these numbers are not product capacity claims.

| Measurement | `node:sqlite` | `better-sqlite3` |
| --- | ---: | ---: |
| 26-table migration DDL | 0.70 ms | 0.74 ms |
| 20,000-row transaction | 14.31 ms | 19.77 ms |
| 20,100-row online backup | 1.96 ms | 2.27 ms |
| Event-loop delay during 30,000 synchronous writes | 19.22 ms | 31.62 ms |
| Bounded writer-lock wait (configured 100 ms) | 101.04 ms | 101.04 ms |
| Online backup result | 5/5 copies contained all 20,100 rows | 5/5 copies contained all 20,100 rows |
| Close/reopen result | All 5 rounds retained all committed rows | All 5 rounds retained all committed rows |

The Node built-in backup API returned `ERR_SQLITE_ERROR: not an error` in four of five exploratory runs when the backup and writes used the *same* connection. Both candidates passed when backup used an independent read-only source connection while the existing Store connection handled writes. `GatewayStore.backupTo()` follows the latter pattern. Keep that test in place if the backup implementation changes.

## Decision

Use `node:sqlite` through `GatewayStore` for the current A2 implementation. In this fixture it had faster transactions and lower event-loop delay, while both candidates passed migration, bounded-lock, online-backup and restart checks. It also avoids a runtime native dependency and a separate binary build path.

This is not a release-level final selection. The Node.js v26.13.0 documentation marks `node:sqlite` **Release Candidate** and documents synchronous database APIs; its previous `DatabaseSync` name is a deprecated alias. The implementation therefore uses the runtime `Database` export while using the available Node types' `DatabaseSync` shape for compile-time typing. Recheck this against the pinned Node release whenever the toolchain changes. The alternative is viable: better-sqlite3 v13 publishes Node-API builds and declares Node `>=22`, but a package install adds native binary distribution to the release surface.

The next selection gate is the architecture's Sandbox Feasibility Spike plus representative product-sized transaction, backup/restart, and event-loop measurements. If either candidate fails the target host/build requirements, retain the Store boundary and switch before the schema becomes a compatibility contract.

References: [Node.js v26.13 SQLite API](https://nodejs.org/download/release/v26.13.0/docs/api/sqlite.html), [better-sqlite3 v13.2.0](https://github.com/WiseLibs/better-sqlite3/releases/tag/v13.2.0), [better-sqlite3 transaction and backup API](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md).
