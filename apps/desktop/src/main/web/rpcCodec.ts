/**
 * JSON-safe RPC codec that preserves binary payloads over HTTP/WebSocket.
 *
 * Electron IPC structured-clones Buffer/Uint8Array. JSON does not, so binary
 * values are represented as `{ __ftBin: 'u8', b64 }` and restored to a fresh
 * Uint8Array (compatible with Buffer.from(u8) in Node).
 */
const BIN_MARKER = '__ftBin'
const BIN_KIND = 'u8'
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function toBase64Bytes(value: ArrayBufferView | ArrayBuffer): string {
  if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') {
    return Buffer.from(new Uint8Array(value as ArrayBuffer)).toString('base64')
  }
  const view = value as ArrayBufferView
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('base64')
}

export function encodeRpcValue(value: unknown): unknown {
  const stack = new WeakSet<object>()

  function visit(v: unknown): unknown {
    if (v === null || typeof v !== 'object') return v
    if (v instanceof Uint8Array || ArrayBuffer.isView(v)) {
      return { [BIN_MARKER]: BIN_KIND, b64: toBase64Bytes(v as ArrayBufferView) }
    }
    if (v instanceof ArrayBuffer || Object.prototype.toString.call(v) === '[object ArrayBuffer]') {
      return { [BIN_MARKER]: BIN_KIND, b64: toBase64Bytes(v as ArrayBuffer) }
    }
    if (v instanceof Date) return v.toISOString()

    if (stack.has(v)) throw new TypeError('Cannot encode cyclic RPC value')
    stack.add(v)
    try {
      if (Array.isArray(v)) return v.map((item) => visit(item))
      if (!isPlainObject(v)) return v
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(v)) {
        if (FORBIDDEN_KEYS.has(key)) continue
        out[key] = visit((v as Record<string, unknown>)[key])
      }
      return out
    } finally {
      stack.delete(v)
    }
  }

  return visit(value)
}

export function decodeRpcValue(value: unknown): unknown {
  const stack = new WeakSet<object>()

  function visit(v: unknown): unknown {
    if (v === null || typeof v !== 'object') return v

    if (!Array.isArray(v)) {
      const obj = v as Record<string, unknown>
      if (
        Object.prototype.hasOwnProperty.call(obj, BIN_MARKER) &&
        obj[BIN_MARKER] === BIN_KIND &&
        typeof obj.b64 === 'string'
      ) {
        const decoded = Buffer.from(obj.b64, 'base64')
        const out = new Uint8Array(decoded.length)
        out.set(decoded)
        return out
      }
    }

    if (stack.has(v)) throw new TypeError('Cannot decode cyclic RPC value')
    stack.add(v)
    try {
      if (Array.isArray(v)) return v.map((item) => visit(item))
      const out: Record<string, unknown> = {}
      for (const key of Object.keys(v as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key)) continue
        out[key] = visit((v as Record<string, unknown>)[key])
      }
      return out
    } finally {
      stack.delete(v)
    }
  }

  return visit(value)
}
