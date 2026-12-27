/**
 * Pure-Node AES-256-GCM backend for Electron's `safeStorage` contract.
 *
 * The WebUI runtime boots the existing main-process modules without Electron.
 * Credentials still need an at-rest key, so this module provides the exact
 * `safeStorage` surface (`isEncryptionAvailable`, `encryptString`,
 * `decryptString`) backed by AES-256-GCM and a key in the data root.
 *
 * Ciphertext layout: "FTGCM1" (6 bytes) || iv (12) || authTag (16) || cipher.
 * Decryption is fail-closed: a bad key, tampered tag, truncated blob or bad
 * magic header throws rather than returning partial plaintext.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { join } from 'node:path'

const MAGIC = Buffer.from('FTGCM1', 'utf8')
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const HEADER_BYTES = MAGIC.length + IV_BYTES + TAG_BYTES
const SCRYPT_SALT = 'fatiao-webui-master-v1'
const HEX_64 = /^[0-9a-fA-F]{64}$/

let masterKey: Buffer | null = null

function validateKey(raw: Buffer): Buffer {
  if (raw.length !== KEY_BYTES) throw new Error('Invalid master key length')
  return raw
}

function deriveMasterKey(secret: string): Buffer {
  if (HEX_64.test(secret)) return validateKey(Buffer.from(secret, 'hex'))
  const derived = scryptSync(secret, SCRYPT_SALT, KEY_BYTES)
  return validateKey(derived)
}

function atomicWritePrivate(filePath: string, contents: string): void {
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`
  let fd: number | null = null
  try {
    fd = openSync(tempPath, 'wx', 0o600)
    writeFileSync(fd, contents, { encoding: 'utf8' })
    try {
      chmodSync(tempPath, 0o600)
    } catch {
      // chmod can be a no-op on some filesystems; mode above still applies on create.
    }
    closeSync(fd)
    fd = null
    renameSync(tempPath, filePath)
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // best effort
    }
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // ignore
    }
    throw err
  }
}

function loadOrCreateFileKey(dataRoot: string): Buffer {
  if (!dataRoot || typeof dataRoot !== 'string') throw new Error('dataRoot is required')
  mkdirSync(dataRoot, { recursive: true })
  const keyPath = join(dataRoot, '.master.key')

  if (existsSync(keyPath)) {
    const stored = readFileSync(keyPath, 'utf8').trim()
    if (!HEX_64.test(stored)) throw new Error('Invalid .master.key file')
    try {
      chmodSync(keyPath, 0o600)
    } catch {
      // best effort
    }
    return validateKey(Buffer.from(stored, 'hex'))
  }

  const generated = randomBytes(KEY_BYTES).toString('hex')
  try {
    atomicWritePrivate(keyPath, generated)
    return validateKey(Buffer.from(generated, 'hex'))
  } catch (err) {
    // Another process may have won the create race; reuse its key if valid.
    if (existsSync(keyPath)) {
      const stored = readFileSync(keyPath, 'utf8').trim()
      if (HEX_64.test(stored)) return validateKey(Buffer.from(stored, 'hex'))
    }
    throw err
  }
}

export interface NodeSafeStorageController {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

export function initNodeSafeStorage(dataRoot: string): NodeSafeStorageController {
  const envKey = process.env.FATIAO_MASTER_KEY
  if (typeof envKey === 'string' && envKey.length > 0) {
    masterKey = deriveMasterKey(envKey)
  } else {
    masterKey = loadOrCreateFileKey(dataRoot)
  }
  return nodeSafeStorage
}

export function isEncryptionAvailable(): boolean {
  return masterKey !== null
}

export function encryptString(plain: string): Buffer {
  if (!masterKey) throw new Error('safeStorage encryption is unavailable')
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  if (tag.length !== TAG_BYTES) throw new Error('Unexpected GCM auth tag length')
  return Buffer.concat([MAGIC, iv, tag, ciphertext])
}

export function decryptString(encrypted: Buffer): string {
  if (!masterKey) throw new Error('safeStorage decryption is unavailable')
  const maybe: unknown = encrypted
  const buf =
    Buffer.isBuffer(maybe)
      ? maybe
      : maybe instanceof Uint8Array
        ? Buffer.from(maybe.buffer, maybe.byteOffset, maybe.byteLength)
        : null
  if (!buf || buf.length < HEADER_BYTES) throw new Error('Invalid encrypted payload')
  if (!buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid encrypted payload header')

  const ivStart = MAGIC.length
  const tagStart = ivStart + IV_BYTES
  const dataStart = tagStart + TAG_BYTES
  const iv = buf.subarray(ivStart, tagStart)
  const tag = buf.subarray(tagStart, dataStart)
  const ciphertext = buf.subarray(dataStart)

  try {
    const decipher = createDecipheriv('aes-256-gcm', masterKey, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('Failed to decrypt secret')
  }
}

export const nodeSafeStorage: NodeSafeStorageController = {
  isEncryptionAvailable,
  encryptString,
  decryptString,
}

export const safeStorage = nodeSafeStorage
export default nodeSafeStorage
