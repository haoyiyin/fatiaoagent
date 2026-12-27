/**
 * virtualNativeImage.ts — pure-Node replacement for Electron `nativeImage`.
 *
 * Used by the headless Chromium bridge so raster deck capture (`artifact/pdf/rasterPdf.ts`)
 * and tray icon decoding (`tray.ts`) can run without Electron. Only the PNG operations
 * those call sites need are implemented: dimensions from IHDR, PNG/data URL round-trip,
 * and lazy Photon-based resizing. Every PNG failure is fail-safe and returns the input.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const requireCjs = createRequire(import.meta.url)
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export interface PngDimensions {
  width: number
  height: number
}

/** Read width/height from a PNG IHDR chunk (bytes 16..23). Invalid input is 0x0. */
export function parsePngDimensions(buf: Buffer): PngDimensions {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return { width: 0, height: 0 }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return { width: 0, height: 0 }
  const chunkType = buf.toString('ascii', 12, 16)
  if (chunkType !== 'IHDR') return { width: 0, height: 0 }
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: 0, height: 0 }
  }
  return { width, height }
}

type PhotonModule = {
  PhotonImage?: {
    new_from_byteslice?: (bytes: Uint8Array) => PhotonImageLike
  }
  resize?: (img: PhotonImageLike, width: number, height: number, filter: number) => PhotonImageLike
  SamplingFilter?: { Lanczos3?: number; Triangle?: number; Nearest?: number }
}
type PhotonImageLike = {
  get_bytes?: () => Uint8Array
  free?: () => void
}

let photonModule: PhotonModule | null | undefined

function loadPhoton(): PhotonModule | null {
  if (photonModule !== undefined) return photonModule
  try {
    const mod = requireCjs('@silvia-odwyer/photon-node') as PhotonModule
    photonModule = mod && typeof mod === 'object' ? mod : null
  } catch {
    photonModule = null
  }
  return photonModule
}

export class VirtualNativeImage {
  private _buffer: Buffer

  constructor(buffer?: Buffer) {
    this._buffer = buffer && Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.alloc(0)
  }

  toPNG(): Buffer {
    return Buffer.from(this._buffer)
  }

  toDataURL(): string {
    return `data:image/png;base64,${this._buffer.toString('base64')}`
  }

  getSize(): PngDimensions {
    return parsePngDimensions(this._buffer)
  }

  isEmpty(): boolean {
    const { width, height } = this.getSize()
    return this._buffer.length === 0 || width <= 0 || height <= 0
  }

  resize(opts: { width?: number; height?: number; quality?: string }): VirtualNativeImage {
    if (this.isEmpty()) return this
    const size = this.getSize()
    const wantW = typeof opts?.width === 'number' && opts.width > 0 ? Math.round(opts.width) : undefined
    const wantH = typeof opts?.height === 'number' && opts.height > 0 ? Math.round(opts.height) : undefined
    let width: number
    let height: number
    if (wantW !== undefined && wantH !== undefined) {
      width = wantW
      height = wantH
    } else if (wantW !== undefined) {
      width = wantW
      height = Math.max(1, Math.round((size.height * wantW) / size.width))
    } else if (wantH !== undefined) {
      height = wantH
      width = Math.max(1, Math.round((size.width * wantH) / size.height))
    } else {
      return this
    }
    if (width === size.width && height === size.height) return this
    try {
      const photon = loadPhoton()
      const PhotonImage = photon?.PhotonImage
      const resize = photon?.resize
      if (!PhotonImage?.new_from_byteslice || typeof resize !== 'function') return this
      const src = PhotonImage.new_from_byteslice(new Uint8Array(this._buffer))
      let dst: PhotonImageLike | null = null
      try {
        const q = (opts?.quality ?? '').toLowerCase()
        const filter =
          q === 'fast'
            ? (photon?.SamplingFilter?.Triangle ?? 2)
            : q === 'best' || q === 'good' || !q
              ? (photon?.SamplingFilter?.Lanczos3 ?? 5)
              : (photon?.SamplingFilter?.Lanczos3 ?? 5)
        dst = resize(src, width, height, filter)
        const bytes = dst.get_bytes?.()
        if (!bytes || bytes.length === 0) return this
        return new VirtualNativeImage(Buffer.from(bytes))
      } finally {
        try {
          dst?.free?.()
        } catch {
          /* ignore */
        }
        try {
          src?.free?.()
        } catch {
          /* ignore */
        }
      }
    } catch {
      // Fail safely: callers (rasterPdf / tray) tolerate the unscaled image.
      return this
    }
  }

  setTemplateImage(_v: boolean): void {
    // Template flag only affects native macOS tray rendering; headless has no native tray.
  }
}

export function createFromBuffer(buf: Buffer): VirtualNativeImage {
  return new VirtualNativeImage(buf)
}

export function createFromPath(filePath: string): VirtualNativeImage {
  try {
    return new VirtualNativeImage(readFileSync(filePath))
  } catch {
    return createEmpty()
  }
}

export function createEmpty(): VirtualNativeImage {
  return new VirtualNativeImage(Buffer.alloc(0))
}
