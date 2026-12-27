#!/usr/bin/env node
/**
 * nodeSafeStorage.selfcheck — pure-Node safeStorage contract.
 *
 * Run: node --import tsx apps/desktop/src/main/web/nodeSafeStorage.selfcheck.mjs
 *
 * Pins AES-256-GCM round-trip, atomic 0o600 key creation/persistence, the
 * FATIAO_MASTER_KEY override, and fail-closed decryption on tampering (the
 * negative control for the auth tag / magic header).
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decryptString,
  encryptString,
  initNodeSafeStorage,
  isEncryptionAvailable,
} from './nodeSafeStorage.ts'

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}
function throws(fn) {
  try {
    fn()
    return null
  } catch (err) {
    return err
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-safe-storage-'))
const savedEnv = process.env.FATIAO_MASTER_KEY
try {
  delete process.env.FATIAO_MASTER_KEY

  const dataRoot = join(root, 'data')
  const controller = initNodeSafeStorage(dataRoot)
  const keyFile = join(dataRoot, '.master.key')
  check('auto-generation creates .master.key', existsSync(keyFile))
  const keyHex = readFileSync(keyFile, 'utf8').trim()
  check('.master.key is 64-char hex', /^[0-9a-f]{64}$/i.test(keyHex), keyHex.length)
  check('.master.key mode is 0600', (statSync(keyFile).mode & 0o777) === 0o600, (statSync(keyFile).mode & 0o777).toString(8))
  check('encryption available after init', isEncryptionAvailable() === true)
  check('returned controller exposes the same contract', typeof controller.encryptString === 'function' && controller.isEncryptionAvailable())

  const plain = 'sk-test-密钥-🔑-abc'
  const sealed = encryptString(plain)
  check('ciphertext starts with FTGCM1 magic', sealed.subarray(0, 6).toString('utf8') === 'FTGCM1')
  check('ciphertext is not plaintext', !sealed.toString('utf8').includes(plain))
  check('round-trip decrypts exact plaintext', decryptString(sealed) === plain)
  check('unicode/empty round-trip', decryptString(encryptString('')) === '' && decryptString(encryptString('密钥-🔑')) === '密钥-🔑')

  const beforeRestart = readFileSync(keyFile, 'utf8')
  initNodeSafeStorage(dataRoot)
  check('restart reuses the persisted key file', readFileSync(keyFile, 'utf8') === beforeRestart)
  check('restart still decrypts previous ciphertext', decryptString(sealed) === plain)

  const envHex = '11'.repeat(32)
  process.env.FATIAO_MASTER_KEY = envHex
  const envRoot = join(root, 'env-data')
  initNodeSafeStorage(envRoot)
  check('FATIAO_MASTER_KEY hex override skips key file creation', !existsSync(join(envRoot, '.master.key')))
  const envSealed = encryptString('env-secret')
  check('hex env key round-trips', decryptString(envSealed) === 'env-secret')
  check('data-root ciphertext fails under env key', throws(() => decryptString(sealed)) !== null)

  process.env.FATIAO_MASTER_KEY = 'passphrase-not-hex'
  initNodeSafeStorage(join(root, 'scrypt-data'))
  const scryptSealed = encryptString('scrypt-secret')
  initNodeSafeStorage(join(root, 'scrypt-data'))
  check('passphrase env key derives deterministically with scrypt', decryptString(scryptSealed) === 'scrypt-secret')

  delete process.env.FATIAO_MASTER_KEY
  initNodeSafeStorage(dataRoot)

  // Negative controls: every corrupt variant must throw rather than return data.
  const tampered = Buffer.from(sealed)
  tampered[tampered.length - 1] ^= 0x01
  check('tampered ciphertext throws (negative control)', throws(() => decryptString(tampered)) !== null)

  const badTag = Buffer.from(sealed)
  badTag[6 + 12] ^= 0x80
  check('tampered auth tag throws', throws(() => decryptString(badTag)) !== null)

  const badMagic = Buffer.from(sealed)
  badMagic[0] = 0x58
  check('bad magic header throws', throws(() => decryptString(badMagic)) !== null)

  check('truncated blob throws', throws(() => decryptString(sealed.subarray(0, 20))) !== null)
} catch (err) {
  failed++
  console.error('  FAIL unexpected error —', err && err.stack ? err.stack : String(err))
} finally {
  if (savedEnv === undefined) delete process.env.FATIAO_MASTER_KEY
  else process.env.FATIAO_MASTER_KEY = savedEnv
  rmSync(root, { recursive: true, force: true })
}

console.log(`nodeSafeStorage.selfcheck: ${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
