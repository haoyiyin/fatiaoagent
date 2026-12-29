/**
 * Per-provider OAuth concurrency coordinator with default local-first admission.
 *
 * Local (desktop) requests and shared (relay) requests for the same OAuth
 * subscription share a provider concurrency limit. Local intent is reserved
 * synchronously and always wins over sharing on simultaneous arrival or during
 * slot handoff, without interrupting an already-running shared request.
 *
 * Zero Electron imports: safe to bundle into `agentWorker.js`.
 */

export type ProviderConcurrencyReason = 'local_busy' | 'provider_concurrency'

export type LocalIntentToken = {
  release: () => void
}

export type AcquireLocalOptions = {
  limit?: number
  signal?: AbortSignal
  intent?: LocalIntentToken
}

export type TryAcquireSharingOptions = {
  limit?: number
  externalLocalInFlight?: number
}

export type TryAcquireSharingResult =
  | { ok: true; release: () => void }
  | { ok: false; reason: ProviderConcurrencyReason }

export type ProviderConcurrencySnapshot = {
  activeLocal: number
  pendingLocal: number
  waitingLocal: number
  activeSharing: number
}

export type ProviderConcurrencyCoordinator = {
  reserveLocalIntent: (providerId: string) => LocalIntentToken
  acquireLocal: (providerId: string, opts?: AcquireLocalOptions) => Promise<() => void>
  tryAcquireSharing: (providerId: string, opts?: TryAcquireSharingOptions) => Promise<TryAcquireSharingResult>
  getLocalInFlightCount: (providerId: string) => number
  getLocalActiveCount: (providerId: string) => number
  getLocalWaitingCount: (providerId: string) => number
  getSharingInFlightCount: (providerId: string) => number
  getSnapshot: (providerId: string) => ProviderConcurrencySnapshot
}

export type ProviderConcurrencyCoordinatorOptions = {
  getLimit?: (providerId: string) => number
}

type LocalWaiter = {
  resolve: (release: () => void) => void
  reject: (err: unknown) => void
  limitOverride?: number
  cleanup: () => void
}

type ProviderSlotState = {
  activeLocal: number
  pendingLocal: number
  activeSharing: number
  localWaiters: Array<LocalWaiter>
}

type IntentState = {
  providerId: string
  pending: boolean
}

function makeAbortError(): Error {
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

function allZero(state: ProviderSlotState): boolean {
  return (
    state.activeLocal === 0 &&
    state.pendingLocal === 0 &&
    state.activeSharing === 0 &&
    state.localWaiters.length === 0
  )
}

export function createProviderConcurrencyCoordinator(
  opts?: ProviderConcurrencyCoordinatorOptions,
): ProviderConcurrencyCoordinator {
  const states = new Map<string, ProviderSlotState>()
  const intentStates = new WeakMap<LocalIntentToken, IntentState>()

  const getState = (providerId: string): ProviderSlotState => {
    let state = states.get(providerId)
    if (!state) {
      state = { activeLocal: 0, pendingLocal: 0, activeSharing: 0, localWaiters: [] }
      states.set(providerId, state)
    }
    return state
  }

  const prune = (providerId: string, state: ProviderSlotState): void => {
    if (allZero(state) && states.get(providerId) === state) states.delete(providerId)
  }

  const normalizeLimit = (value: number | undefined | null): number => {
    if (typeof value !== 'number') return Infinity
    if (Number.isNaN(value)) return 1
    if (value <= 0) return 0
    if (!Number.isFinite(value)) return value > 0 ? Infinity : 0
    return Math.max(1, Math.floor(value))
  }

  const resolveLimit = (providerId: string, overrideLimit?: number): number => {
    if (typeof overrideLimit === 'number') return normalizeLimit(overrideLimit)
    return normalizeLimit(opts?.getLimit?.(providerId) ?? Infinity)
  }

  const consumeIntent = (intent: LocalIntentToken | undefined): void => {
    if (!intent) return
    const st = intentStates.get(intent)
    if (!st || !st.pending) return
    st.pending = false
    intentStates.delete(intent)
    const providerState = states.get(st.providerId)
    if (!providerState) return
    providerState.pendingLocal = Math.max(0, providerState.pendingLocal - 1)
  }

  const makeLocalRelease = (providerId: string): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      const state = states.get(providerId)
      if (!state) return
      state.activeLocal = Math.max(0, state.activeLocal - 1)
      handoffLocalWaiters(providerId, state)
      prune(providerId, state)
    }
  }

  const makeSharingRelease = (providerId: string): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      const state = states.get(providerId)
      if (!state) return
      state.activeSharing = Math.max(0, state.activeSharing - 1)
      handoffLocalWaiters(providerId, state)
      prune(providerId, state)
    }
  }

  const handoffLocalWaiters = (providerId: string, state: ProviderSlotState): void => {
    while (state.localWaiters.length > 0) {
      const waiter = state.localWaiters[0]
      const rawLimit = resolveLimit(providerId, waiter.limitOverride)
      const limit = rawLimit <= 0 ? 1 : rawLimit
      if (state.activeLocal + state.activeSharing >= limit) break
      state.localWaiters.shift()
      waiter.cleanup()
      state.activeLocal += 1
      waiter.resolve(makeLocalRelease(providerId))
    }
  }

  const reserveLocalIntent = (providerId: string): LocalIntentToken => {
    const state = getState(providerId)
    state.pendingLocal += 1
    const token: LocalIntentToken = {
      release: () => {
        const st = intentStates.get(token)
        if (!st || !st.pending) return
        st.pending = false
        intentStates.delete(token)
        const providerState = states.get(st.providerId)
        if (!providerState) return
        providerState.pendingLocal = Math.max(0, providerState.pendingLocal - 1)
        prune(st.providerId, providerState)
      },
    }
    intentStates.set(token, { providerId, pending: true })
    return token
  }

  const acquireLocal = (providerId: string, localOpts?: AcquireLocalOptions): Promise<() => void> => {
    const signal = localOpts?.signal
    if (signal?.aborted) {
      consumeIntent(localOpts?.intent)
      const existing = states.get(providerId)
      if (existing) prune(providerId, existing)
      return Promise.reject(makeAbortError())
    }
    consumeIntent(localOpts?.intent)
    const state = getState(providerId)
    const rawLimit = resolveLimit(providerId, localOpts?.limit)
    const limit = rawLimit <= 0 ? 1 : rawLimit
    if (state.activeLocal + state.activeSharing < limit && state.localWaiters.length === 0) {
      state.activeLocal += 1
      return Promise.resolve(makeLocalRelease(providerId))
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: LocalWaiter = {
        resolve,
        reject,
        limitOverride: localOpts?.limit,
        cleanup: () => {},
      }
      const onAbort = (): void => {
        const idx = state.localWaiters.indexOf(waiter)
        if (idx >= 0) state.localWaiters.splice(idx, 1)
        waiter.cleanup()
        prune(providerId, state)
        reject(makeAbortError())
      }
      waiter.cleanup = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      if (signal) {
        if (signal.aborted) {
          prune(providerId, state)
          reject(makeAbortError())
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      state.localWaiters.push(waiter)
    })
  }

  const tryAcquireSharing = async (
    providerId: string,
    sharingOpts?: TryAcquireSharingOptions,
  ): Promise<TryAcquireSharingResult> => {
    const firstLimit = resolveLimit(providerId, sharingOpts?.limit)
    if (!(firstLimit > 0)) return { ok: false, reason: 'provider_concurrency' }
    const firstState = states.get(providerId)
    const firstActiveLocal = firstState?.activeLocal ?? 0
    const firstPendingLocal = firstState?.pendingLocal ?? 0
    const firstWaitingLocal = firstState?.localWaiters.length ?? 0
    const firstActiveSharing = firstState?.activeSharing ?? 0
    const firstEffectiveLocal = Math.max(firstActiveLocal, sharingOpts?.externalLocalInFlight ?? 0)
    if (firstWaitingLocal > 0) {
      return { ok: false, reason: 'local_busy' }
    }
    const firstTotalDemand = firstEffectiveLocal + firstPendingLocal + firstActiveSharing
    if (firstTotalDemand >= firstLimit) {
      return {
        ok: false,
        reason:
          firstEffectiveLocal > 0 || firstPendingLocal > 0 ? 'local_busy' : 'provider_concurrency',
      }
    }

    // One microtask barrier: synchronously-claiming local requests arriving in
    // the same JS turn always win before a shared slot is granted.
    await Promise.resolve()

    const limit = resolveLimit(providerId, sharingOpts?.limit)
    if (!(limit > 0)) return { ok: false, reason: 'provider_concurrency' }
    const state = getState(providerId)
    const effectiveLocal = Math.max(state.activeLocal, sharingOpts?.externalLocalInFlight ?? 0)
    if (state.localWaiters.length > 0) {
      prune(providerId, state)
      return { ok: false, reason: 'local_busy' }
    }
    const totalDemand = effectiveLocal + state.pendingLocal + state.activeSharing
    if (totalDemand >= limit) {
      prune(providerId, state)
      return {
        ok: false,
        reason:
          effectiveLocal > 0 || state.pendingLocal > 0 ? 'local_busy' : 'provider_concurrency',
      }
    }
    state.activeSharing += 1
    return { ok: true, release: makeSharingRelease(providerId) }
  }

  const getSnapshot = (providerId: string): ProviderConcurrencySnapshot => {
    const state = states.get(providerId)
    if (!state) {
      return { activeLocal: 0, pendingLocal: 0, waitingLocal: 0, activeSharing: 0 }
    }
    return {
      activeLocal: state.activeLocal,
      pendingLocal: state.pendingLocal,
      waitingLocal: state.localWaiters.length,
      activeSharing: state.activeSharing,
    }
  }

  return {
    reserveLocalIntent,
    acquireLocal,
    tryAcquireSharing,
    getLocalInFlightCount: (providerId: string) => {
      const state = states.get(providerId)
      if (!state) return 0
      return state.activeLocal + state.pendingLocal + state.localWaiters.length
    },
    getLocalActiveCount: (providerId: string) => states.get(providerId)?.activeLocal ?? 0,
    getLocalWaitingCount: (providerId: string) => states.get(providerId)?.localWaiters.length ?? 0,
    getSharingInFlightCount: (providerId: string) => states.get(providerId)?.activeSharing ?? 0,
    getSnapshot,
  }
}
