# Retention

Gateway retention runs every minute while the persisted system mode is `ready`. Each tick handles at most 500 old event rows, 500 eligible settled Job Run rows, and 500 unreferenced Tool outputs. It also removes at most 10,000 expired Idempotency Keys, 10,000 expired Provider State rows, and 10,000 old operation-ledger rows per tick. These changes run through the Storage Writer at background priority. The task pauses during backup and Restore maintenance and honors `retention.enabled`.

```yaml
retention:
  enabled: true
  streaming_events: 7d
  unreferenced_tool_output: 30d
  settled_job_runs: 30d
  operation_ledger: 7d
  backups:
    keep_last: 7
```

Periods accept whole days from `1d` through `3650d`.

`operation_ledger` controls the age after which `storage_commit_ledger` rows can be removed. Its minimum is one day, matching or exceeding the fixed 24-hour Admission Idempotency Key lifetime. This prevents ledger cleanup from removing a result still needed by an unexpired replay key. Expired Idempotency Keys and Provider State rows are cleaned using their persisted expiration timestamps; Provider State without an expiration is retained.

## Streaming events

Events older than `streaming_events` are eligible only when their Run is terminal and has no open Recovery Review, pending Approval, unsettled Budget reservation, active Idempotency reference, current scheduler dedup reference, unresolved Execution state, or Receipt awaiting adoption or Spool cleanup. Events without a Run can be removed after the same time limit. Canonical messages and execution evidence are not removed by event retention.

The Store persists a global SSE retention floor in the same transaction as deletion. A reconnect cursor below that floor receives HTTP `409 event_cursor_expired` with the current Data Epoch and retention floor. Reconnect without `Last-Event-ID` to replay the rows that remain; after replay the stream advances its cursor to the floor.

## Settled Job Runs

Automatic scheduled Job Run metadata older than `settled_job_runs` is eligible only after its Run reaches a terminal state and its scheduler dedup key is no longer needed by a current coalesced occurrence. Active idempotency references, unresolved Reviews, pending Approvals, unsettled Budget reservations and unresolved Execution/Receipt state protect the row. The cleanup clears `runs.job_run_id` before deleting the Job Run row; the Run, messages, model/tool call history and audit records remain.

Manual Job Run rows remain because their idempotency digests have no separate expiration record. This preserves replay behavior for a previously accepted manual trigger.

## Backups and diagnostic logs

Backup archives are not automatically deleted. `retention.backups.keep_last` is used by the explicit, audited Admin retention plan and prune commands; see [Backup and Restore](backup.md).

For the reference systemd deployment, Gateway logs go to the dedicated `qorkbot` journald namespace with a 14-day maximum retention and bounded disk use. That setting applies only when the namespace configuration from [systemd deployment](deployment-systemd.md) is installed. Other launch methods inherit their host's stdout/stderr policy.

The current Gateway does not store tool output in a separate file store. After `unreferenced_tool_output`, terminal Run tool results are cleared only if no authoritative message references the Tool Call, no Execution is selected, and the same recovery, approval, budget, idempotency and scheduler protections pass. Referenced logical results, selected execution results and execution evidence remain intact.

This retention task does not age out canonical Runs or messages, model invocation/attempt request and response snapshots, Execution history, immutable Receipts, or audit records. Those records require a separately reviewed archival and recovery policy; database growth projections must include them until that policy is implemented.
