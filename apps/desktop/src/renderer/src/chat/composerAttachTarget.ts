/**
 * Which draft a queued paste/drop belongs to.
 *
 * `ChatComposer` is keyed by session id (`ChatPanel`), so a gesture captured in
 * session A can RUN after the user switched to B: A's composer is unmounted, its
 * `chipInputRef` is null and B's chips are the only ones mounted. Measuring the
 * gesture against whatever is on screen then (a) pruned A's staged uploads with
 * B's `relPath`s — `pruneStagedUploads` deletes every staged copy the keep list
 * does not mention, so A's unsent draft files were deleted while their chips
 * stayed in A's draft, and (b) named/counted the new files against B's draft.
 *
 * The answer is always the ORIGINAL session's draft: the live chips only while
 * that composer still owns the session, otherwise the stashed / persisted draft
 * for `sessionId` — never another session's attachments.
 *
 * Pure on purpose: the ordering selfcheck (`composerAttachTarget.selfcheck.mjs`)
 * drives the A→B switch without React or Electron.
 */
import type { Attachment } from '../types/session'

export type AttachTargetInput = {
  /** The session the gesture was queued for — never "whatever is selected now". */
  sessionId: string
  /** The session selected right now. */
  activeSessionId: string | null | undefined
  /**
   * `chipInputRef.current?.getAttachments()`. `undefined` (not `[]`) once the
   * composer unmounted — an empty mounted composer still returns `[]`.
   */
  liveAttachments?: readonly Attachment[]
  /** `composerStash.get(sessionId)?.attachments` — the draft as it was when its composer went away. */
  stashedAttachments?: readonly Attachment[]
  /** Persisted mirror of the same draft (`Session.draftAttachments`). */
  storedAttachments?: readonly Attachment[]
}

export type AttachTarget = {
  /** The original draft's attachments: what the cap and the naming compare against, and what the prune keeps. */
  attachments: readonly Attachment[]
  /** True only while the mounted composer still holds THIS session's chips. */
  ownsComposer: boolean
}

export function resolveAttachTarget(input: AttachTargetInput): AttachTarget {
  const ownsComposer = input.liveAttachments !== undefined && input.activeSessionId === input.sessionId
  if (ownsComposer) return { attachments: input.liveAttachments ?? [], ownsComposer: true }
  return {
    attachments: input.stashedAttachments ?? input.storedAttachments ?? [],
    ownsComposer: false,
  }
}
