import { createChannelOutbox } from '../lib/outbox.js'

export const { readOutbox, writeOutbox, enqueueOutbox, OUTBOX_LIMITS } = createChannelOutbox('telegram', (e) => Boolean(e.peerKey && e.botId))
