/**
 * One file picker at a time per composer.
 *
 * Two attach clicks in flight both call `session:uploadFiles` for the same draft
 * session: both used to target `sessions/.staging/<id>/uploads/`, the first one's
 * materialisation deleted that tree, and the second `copyFileSync` died with
 * ENOENT → 「文件上传失败」 (issue #21). Main now resolves the destination at copy
 * time, so neither copy dies; what this guard removes is the second *picker* —
 * clicking the paperclip twice opened two stacked native dialogs, and the second
 * one's result was thrown away by the race anyway.
 *
 * Keyed so a slow attach in one session never swallows a click in another.
 *
 * Two entry points share the one slot:
 *  - `withAttachLock` — deliberately swallows (the picker: one dialog at a time);
 *  - `serializeAttachGesture` — queues (a paste/drop carries the file itself, so
 *    dropping it loses the user's data; see the comment there).
 */
const inFlight = new Set<string>()

/** Gestures parked on `key` until the current holder releases the slot. */
const slotWaiters = new Map<string, Array<() => void>>()
/** Tail of the gesture chain, per key: gestures keep the order the user made them in. */
const gestureTails = new Map<string, Promise<unknown>>()

/** The New Task page's draft composer has no session id until its first upload
 *  resolves, so it keys on the page instead. */
export const DRAFT_ATTACH_KEY = 'new-task-draft'

export function isAttachInFlight(key: string): boolean {
  return inFlight.has(key)
}

function wakeSlotWaiters(key: string): void {
  const parked = slotWaiters.get(key)
  if (!parked || parked.length === 0) return
  slotWaiters.delete(key)
  for (const resume of parked) resume()
}

async function claimSlot(key: string): Promise<void> {
  // Re-check after every wake-up: `wakeSlotWaiters` releases the whole parked
  // list at once, and only the first of them may take the slot.
  while (inFlight.has(key)) {
    await new Promise<void>((resume) => {
      const parked = slotWaiters.get(key) ?? []
      parked.push(resume)
      slotWaiters.set(key, parked)
    })
  }
  // TAKE the slot in the same synchronous continuation as that last check. An
  // `await` between the check and the claim (the old shape: `await claimSlot();
  // inFlight.add(key)`) let a click that landed in the microtask gap hold the
  // slot and then have the gesture delete the picker's lock when it finished —
  // the dialog stayed open with `inFlight` clear, so the next paperclip click
  // stacked a second native dialog while the gesture ingested beside it.
  inFlight.add(key)
}

/**
 * Run an already-accepted attach gesture (a clipboard paste or a file drop)
 * FIFO, waiting for whatever holds `key` — a slow ingest, or the native picker
 * dialog, which holds the slot for as long as it is open.
 *
 * `withAttachLock` deliberately SWALLOWS a second call (it exists to stop two
 * stacked pickers), which is fine for the paperclip: the user sees one dialog
 * and can click again. It is not fine for a gesture, because the file is the
 * whole payload — the early `isAttachInFlight` return used to throw a pasted
 * screenshot away and toast 「附件数量已达上限」 although the composer held one
 * chip. A gesture is therefore queued, never dropped, and only the ATTACHMENT_MAX
 * cap can reject it (inside the body, against the live chip count).
 */
export async function serializeAttachGesture<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = gestureTails.get(key)
  // A failed gesture must not poison the ones queued behind it.
  const settled = previous ? previous.then(() => undefined, () => undefined) : Promise.resolve()
  const task = settled.then(async () => {
    // `claimSlot` takes the slot itself, atomically with its last free-check.
    await claimSlot(key)
    try {
      return await run()
    } finally {
      inFlight.delete(key)
      wakeSlotWaiters(key)
    }
  })
  const tail = task.then(
    () => undefined,
    () => undefined,
  )
  gestureTails.set(key, tail)
  void tail.then(() => {
    if (gestureTails.get(key) === tail) gestureTails.delete(key)
  })
  return task
}

/**
 * Run `fn` unless an attach for `key` is already running; returns undefined when
 * this call was swallowed. The lock is released even when `fn` throws — a stuck
 * lock would leave the paperclip dead for the rest of the session.
 */
export async function withAttachLock<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (inFlight.has(key)) return undefined
  inFlight.add(key)
  try {
    return await fn()
  } finally {
    inFlight.delete(key)
    // A gesture parked behind this holder (e.g. the picker dialog) may run now.
    wakeSlotWaiters(key)
  }
}
