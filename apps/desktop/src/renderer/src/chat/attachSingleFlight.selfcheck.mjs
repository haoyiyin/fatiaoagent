#!/usr/bin/env node
/**
 * Self-check for the composer's attach lock (issue #21).
 * Run: node apps/desktop/src/renderer/src/chat/attachSingleFlight.selfcheck.mjs
 *
 * The bug this guards: two attach clicks in flight → two stacked pickers and two
 * `session:uploadFiles` calls for the same draft session, whose copies raced the
 * first one's materialisation. Main resolves the target at copy time now; the
 * renderer must simply not start a second picker.
 *
 * Second gate (bottom half): a PICKER may be swallowed, a GESTURE (paste/drop) may
 * not. `attachFiles` used to early-return on `isAttachInFlight(sid)` with
 * 「附件数量已达上限」, so a screenshot pasted while another ingest ran — or while the
 * native picker dialog was open — was thrown away. `serializeAttachGesture` queues
 * those FIFO instead; the picker-side swallow above is unchanged.
 */
import { isAttachInFlight, withAttachLock, serializeAttachGesture, DRAFT_ATTACH_KEY } from './attachSingleFlight.ts'

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}
async function checkAsync(name, fn) {
  checks++
  try {
    await fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL  ${name}: ${e.message}`)
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

await checkAsync('a second attach while one is running is swallowed (picker opens once)', async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const first = withAttachLock('sess-a', async () => {
    calls++
    await gate
    return 'first'
  })
  const second = withAttachLock('sess-a', async () => {
    calls++
    return 'second'
  })
  if (isAttachInFlight('sess-a') !== true) throw new Error('lock not reported as in-flight while pending')
  release()
  const [a, b] = await Promise.all([first, second])
  if (calls !== 1) throw new Error(`inner ran ${calls} times, expected 1`)
  if (a !== 'first') throw new Error(`first returned ${a}`)
  if (b !== undefined) throw new Error(`swallowed call returned ${b}`)
  if (isAttachInFlight('sess-a')) throw new Error('lock not released after the first attach resolved')
})

await checkAsync('once the first attach resolved, the paperclip works again', async () => {
  let calls = 0
  const r1 = await withAttachLock('sess-b', async () => {
    calls++
    return 'one'
  })
  const r2 = await withAttachLock('sess-b', async () => {
    calls++
    return 'two'
  })
  if (r1 !== 'one' || r2 !== 'two') throw new Error(`second call was swallowed: ${r1}/${r2}`)
  if (calls !== 2) throw new Error(`inner ran ${calls} times, expected 2`)
})

await checkAsync('a throwing attach still releases the lock (paperclip is not bricked)', async () => {
  await withAttachLock('sess-c', async () => {
    throw new Error('upload exploded')
  }).catch(() => {})
  if (isAttachInFlight('sess-c')) throw new Error('lock leaked after a failed attach')
  let ran = false
  await withAttachLock('sess-c', async () => {
    ran = true
  })
  if (!ran) throw new Error('lock was not released, the next attach was swallowed')
})

await checkAsync('a pending attach in one session does not block another session', async () => {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const pending = withAttachLock('sess-d', async () => {
    await gate
    return 'd'
  })
  let otherRan = false
  const other = await withAttachLock('sess-e', async () => {
    otherRan = true
    return 'e'
  })
  if (!otherRan || other !== 'e') throw new Error('a different session was blocked')
  release()
  await pending
})

await checkAsync('the New Task draft key is shared by every click on that page', async () => {
  let calls = 0
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const first = withAttachLock(DRAFT_ATTACH_KEY, async () => {
    calls++
    await gate
    return 'draft'
  })
  const second = withAttachLock(DRAFT_ATTACH_KEY, async () => {
    calls++
    return 'draft-2'
  })
  release()
  const [a, b] = await Promise.all([first, second])
  if (calls !== 1 || a !== 'draft' || b !== undefined) {
    throw new Error(`draft page allowed ${calls} concurrent pickers (${a}/${b})`)
  }
  await tick()
})

// ── gestures (paste / drop) queue instead of being swallowed ──────────────────
// The bug this pins: `attachFiles` used to return early on `isAttachInFlight(sid)`
// with 「附件数量已达上限」, so a screenshot pasted (or a file dropped) while another
// ingest — or the native picker dialog, which holds the lock while it is open — was
// running was thrown away: no chip, no staged bytes, nothing to recover. A gesture
// carries the file itself, so losing it is data loss; it must wait instead.
await checkAsync('a paste landing while another attach runs is queued, not dropped', async () => {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const ran = []
  const picker = withAttachLock('sess-g1', async () => {
    ran.push('picker')
    await gate
  })
  const g1 = serializeAttachGesture('sess-g1', async () => {
    ran.push('paste-1')
  })
  const g2 = serializeAttachGesture('sess-g1', async () => {
    ran.push('paste-2')
  })
  await tick()
  if (ran.join(',') !== 'picker') throw new Error(`a gesture ran while the attach slot was held: ${ran.join(',')}`)
  release()
  await Promise.all([picker, g1, g2])
  if (ran.join(',') !== 'picker,paste-1,paste-2') throw new Error(`gestures were reordered or lost: ${ran.join(',')}`)
  if (isAttachInFlight('sess-g1')) throw new Error('gesture queue leaked the attach slot')
})

await checkAsync('every queued paste runs exactly once (two pastes in flight)', async () => {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const seen = []
  const blocker = serializeAttachGesture('session-g2', async () => {
    await gate
  })
  const a = serializeAttachGesture('session-g2', async () => {
    seen.push('a')
  })
  const b = serializeAttachGesture('session-g2', async () => {
    seen.push('b')
  })
  const c = serializeAttachGesture('session-g2', async () => {
    seen.push('c')
  })
  release()
  await Promise.all([blocker, a, b, c])
  if (seen.join(',') !== 'a,b,c') throw new Error(`queued pastes ran as ${seen.join(',') || '(none)'}`)
})

await checkAsync('a throwing gesture does not wedge the ones queued behind it', async () => {
  const seen = []
  const boom = serializeAttachGesture('sess-g3', async () => {
    throw new Error('ingest exploded')
  })
  const after = serializeAttachGesture('sess-g3', async () => {
    seen.push('after')
  })
  await boom.catch(() => {})
  await after
  if (seen.join(',') !== 'after') throw new Error('a failed paste wedged the queue')
  if (isAttachInFlight('sess-g3')) throw new Error('lock leaked after a failed gesture')
})

await checkAsync('a drop queued behind the open picker runs after the dialog closes', async () => {
  // The picker dialog holds the attach lock for as long as it is open (minutes on a
  // real machine). A drop/paste in that window used to be swallowed; it must run
  // once the dialog closes, and it must NOT touch the picker's staged copies before
  // that.
  let closeDialog
  const dialog = withAttachLock('sess-g4', async () => {
    await new Promise((r) => {
      closeDialog = r
    })
  })
  let ran = false
  const drop = serializeAttachGesture('sess-g4', async () => {
    ran = true
  })
  await tick()
  if (ran) throw new Error('the drop ran while the picker dialog was still open')
  closeDialog()
  await Promise.all([dialog, drop])
  if (!ran) throw new Error('the drop was swallowed by the open picker')
})

// ── the claim itself must be atomic against a picker click ────────────────────
// The gesture body is a promise continuation, and anything queued behind it in the
// SAME microtask drain runs in the middle of it. `claimSlot` used to end at the
// "is the slot free?" check and the caller did `inFlight.add(key)` one `await`
// later: a paperclip click landing in that gap took the slot first, the gesture ran
// inside the picker's slot, and its `finally` deleted the PICKER's lock — the
// native dialog stayed open while `isAttachInFlight` read false, so the next click
// stacked a second dialog beside a running ingest.
await checkAsync('a picker click in the claim gap cannot steal the slot', async () => {
  const key = 'sess-g5'
  let pickerOpened = false
  let pickerHeldSlot = false
  let releasePicker = () => {}
  let gestureRan = false
  // Queue the gesture body first, the picker click second: the click runs between
  // the body's free-check and its claim on the old implementation.
  const gesture = serializeAttachGesture(key, async () => {
    gestureRan = true
  })
  queueMicrotask(() => {
    void withAttachLock(key, async () => {
      pickerOpened = true
      pickerHeldSlot = isAttachInFlight(key)
      await new Promise((r) => {
        releasePicker = r
      })
    })
  })
  await tick()
  if (!gestureRan) throw new Error(`the gesture never ran (picker opened: ${pickerOpened})`)
  if (pickerOpened && !isAttachInFlight(key)) {
    throw new Error('the gesture released a lock it did not own; the picker dialog was still open')
  }
  if (pickerOpened) throw new Error('a picker click in the claim gap stole the busy slot')
  releasePicker()
  await gesture
  if (isAttachInFlight(key)) throw new Error('slot leaked after the gesture')
  if (pickerHeldSlot) throw new Error('picker was allowed to run while the gesture held the slot')
})

console.log(failed === 0 ? `ALL PASS (${checks})` : `${failed}/${checks} FAILED`)
process.exit(failed === 0 ? 0 : 1)
