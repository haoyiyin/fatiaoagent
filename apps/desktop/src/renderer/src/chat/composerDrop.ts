export const DROP_FILE_MAX = 10
export const DROP_FILE_BYTES_MAX = 50 * 1024 * 1024

export type DroppedFile = { name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }

/**
 * Copy a drop's files DURING the event dispatch, before the handler awaits.
 *
 * A browser `DataTransfer` is only readable for the duration of the event that
 * carries it: Chromium empties the drag data store once `onDrop` returns. A
 * gesture can be queued behind a slow ingest or the native picker dialog, so
 * reading `event.dataTransfer.files` inside that queued body yielded an empty
 * list — the dropped file vanished with no chip and (because the count was 0)
 * not even a warning. Snapshot first; queue the snapshot.
 */
export function snapshotDropFiles(
  dataTransferLike: { files?: ArrayLike<DroppedFile> | Iterable<DroppedFile> | null } | null | undefined,
): DroppedFile[] {
  return Array.from(dataTransferLike?.files ?? [])
}

export function collectDroppedFiles(
  dataTransferLike: { files?: ArrayLike<DroppedFile> | Iterable<DroppedFile> | null },
  maxCount = DROP_FILE_MAX,
  maxBytes = DROP_FILE_BYTES_MAX,
): { accepted: DroppedFile[]; rejectedOversize: DroppedFile[]; rejectedCount: number } {
  const files = Array.from(dataTransferLike.files ?? [])
  const accepted: DroppedFile[] = []
  const rejectedOversize: DroppedFile[] = []
  for (const file of files) {
    if (file.size > maxBytes) rejectedOversize.push(file)
    else if (accepted.length < maxCount) accepted.push(file)
  }
  return { accepted, rejectedOversize, rejectedCount: files.length - accepted.length - rejectedOversize.length }
}
