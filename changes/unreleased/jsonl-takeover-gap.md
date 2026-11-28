### Fixed

- **`JsonlWorkflowEventExporter` lock takeover**: the exporter that holds
  the takeover claim for a dead writer's lock now swaps that lock for its own
  in one rename, instead of deleting it and then creating its own. Before,
  another exporter that tried the directory between the delete and the
  create took the lock, and the exporter that did the takeover failed with
  `WORKFLOW_STORAGE_UNAVAILABLE`. There was still one writer, but the claim
  no longer decided which one. Exporters that wait for a takeover now read
  only its claim, not the lock, because Windows refuses the rename while
  another process has the lock open. When the rename is refused anyway, the
  claimer tries again under its claim until the takeover wait ends. A lock
  that cannot be replaced fails with the file system code (for example
  `EPERM`) in the message and in `details.code`, on every platform. See
  [Known limits of the JSONL exporter lock](docs/workflow-durability.md#known-limits-of-the-jsonl-exporter-lock).
