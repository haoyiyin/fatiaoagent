// Browser-safe RPC value codec shared by the WebUI transport.
//
// Binary payloads (desktop view frames, uploads, artifact images) cross the
// HTTP/WS boundary as JSON. Node `Buffer` is not available in the browser, so
// base64 conversion is implemented on top of the standard `btoa`/`atob` with a
// chunked loop (a single spread/apply over a multi-MB image would blow the
// call stack). Unsafe own keys (`__proto__`, `constructor`, `prototype`) are
// stripped on every object so a hostile server/proxy payload cannot pollute
// prototypes on decode.

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const BASE64_CHUNK = 0x8000

export interface WebRpcBinaryValue {
  __ftBin: 'u8'
  b64: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function uint8ToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return ''
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
    const end = Math.min(offset + BASE64_CHUNK, bytes.length)
    let chunk = ''
    for (let i = offset; i < end; i++) chunk += String.fromCharCode(bytes[i])
    binary += chunk
  }
  return btoa(binary)
}

export function base64ToUint8(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function encodeBytes(bytes: Uint8Array): WebRpcBinaryValue {
  return { __ftBin: 'u8', b64: uint8ToBase64(bytes) }
}

export function encodeWebRpcValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return encodeBytes(value)
  if (value instanceof ArrayBuffer) return encodeBytes(new Uint8Array(value))
  if (Array.isArray(value)) return value.map((item) => encodeWebRpcValue(item))
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      if (UNSAFE_KEYS.has(key)) continue
      out[key] = encodeWebRpcValue(value[key])
    }
    return out
  }
  return value
}

export function decodeWebRpcValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => decodeWebRpcValue(item))
  if (isPlainObject(value)) {
    if (value.__ftBin === 'u8' && typeof value.b64 === 'string') {
      return base64ToUint8(value.b64)
    }
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value)) {
      if (UNSAFE_KEYS.has(key)) continue
      out[key] = decodeWebRpcValue(value[key])
    }
    return out
  }
  return value
}
