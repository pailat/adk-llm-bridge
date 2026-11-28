### Fixed

- **`JsonlWorkflowEventExporter` lock takeover**: the exporter that holds
  the takeover claim for a dead writer's lock now swaps that lock for its own
  in one rename, instead of deleting it and then creating its own. Before,
  another exporter that tried the directory between the delete and the
  create took the lock, and the exporter that did the takeover failed with
  `WORKFLOW_STORAGE_UNAVAILABLE`. There was still one writer, but the claim
  no longer decided which one. On Windows, which refuses the rename while
  another process reads the lock, the claimer tries again under its claim
  until the takeover wait ends, and a lock that keeps refusing it fails with
  the file system code (for example `EPERM`) in the error. See
  [Known limits of the JSONL exporter lock](docs/workflow-durability.md#known-limits-of-the-jsonl-exporter-lock).
