# Workspace synchronization and explicit history

## Establish a coherent baseline

- Start with `workspace_info` to obtain the baseline `workspaceVersion` and `syncCursor`.
- Page through the required projects and tasks at that version. Include archived tasks for a full workspace sync. Restart from a fresh baseline if the version changes or any cursor expires.
- Apply the complete listing before saving the cursor.

## Apply changes

- Pass the last applied `syncCursor` as `workspace_info.since`. Read changed records by ID where needed.
- Pass each `nextCursor` to the same `workspace_info.since` argument. Save the new `syncCursor` after applying the full sequence.
- Rebuild the baseline when the server signals `requiresFullSync` after a restore, a retention gap or a stale snapshot.

## Trace retained history

Call `get_task_activity` only for an explicit history request. Follow the task-specific cursor and restart without it if the task version changes. Consult the schema for page bounds. Ordinary reads and synchronization omit activity.
