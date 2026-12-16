# Recovery Review Operations

Recovery Reviews keep a Bot's active Run and Ownership in `manual_review` while execution, launch, result, or side-effect facts remain unresolved. They do not expire automatically.

At normal startup the Gateway scans its private `execution/receipts/` spool before recovering owned Runs. Valid signed receipts are imported idempotently; the Recovery Gate evaluates them with the persisted Execution facts. After adoption, the Gateway removes the file and records the cleanup acknowledgement. Invalid or unimportable receipts are retained, and affected Runs remain subject to recovery review. Restore Quarantine deliberately skips this automatic recovery path.

List current and historical reviews through the local Admin Socket:

```bash
pnpm admin "$SOCKET" recovery-reviews
```

An administrator may explicitly abandon an active review after inspecting its evidence:

```bash
pnpm admin "$SOCKET" abandon-recovery-review <review-id> "<reason for accepting the unresolved business impact>"
```

The server requires an active `open` or `investigating` review, its Run to remain in `manual_review`, and the Bot's Ownership pointer to match. Every registered Execution must have a closed Launch Authorization and either verified `not_started` facts or a stopped process. If a review references an Execution that is absent from the Registry, or a potentially dispatched Tool Call has no Execution Anchor, the request is rejected. Restore Quarantine and backup maintenance also block this operation; historical Restore dispositions use the separate `resolve-restore-run` command.

Abandonment records the administrator, reason, Execution IDs, unresolved Tool Call IDs, event, and audit entry in one SQLite transaction. Unresolved logical Tool Calls become `abandoned` and their active Execution pointers are cleared; immutable Execution and Receipt evidence stays intact. It means the administrator accepts the remaining unknown business impact. It does not claim that a tool succeeded or had no effect, does not undo external changes, and does not retry the tool. The response and audit record retain an operator-follow-up marker for unresolved external effects. Receipt adoption and evidence-based reconciliation should be preferred whenever trusted evidence can resolve the review.
