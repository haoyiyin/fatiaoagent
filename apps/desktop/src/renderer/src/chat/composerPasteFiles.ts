/**
 * QA-1029b lane D — clipboard files on their way to the composer's ONE upload path.
 *
 * The paste handler in `KbChipInput` stays upload-agnostic: it hands the raw
 * `clipboardData.files` to its caller and this module decides which of them are
 * attachable. Kept out of the .tsx so the plain-node selfcheck can import it.
 *
 * QA-1029c: Every clipboard file is attachable, not only images. Copying a file in
 * Explorer/Finder and pasting it gives `Files` (not a bitmap); the old image-only
 * filter dropped those silently, so the paste looked like a no-op. Ingest already
 * enforces the real limits (50 MiB, reserved names, extension allowlist), so this
 * module only has to name unnamed entries.
 */

const EXT_BY_TYPE: Record<string, string> = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' }

/** Extension from a MIME type; `image/png` → `png`. `''` when the type tells us nothing. */
function extOf(type: string): string {
  const mapped = EXT_BY_TYPE[type.toLowerCase()]
  if (mapped) return mapped
  const [top, sub = ''] = type.toLowerCase().split('/')
  if (top !== 'image') return ''
  const clean = sub.replace(/[^a-z0-9]/g, '')
  return clean || 'png'
}

/**
 * Chromium delivers clipboard screenshots with a synthetic placeholder name like
 * `image.png` (not `""`). Treat those as anonymous bitmaps, but keep a real OS
 * file path or a real user filename (screen.png, 截图 …) untouched.
 */
export function isGenericClipboardImageName(file: File): boolean {
  const rawPath = (file as File & { path?: unknown }).path
  if (typeof rawPath === 'string' && rawPath.trim() !== '') return false
  if (!extOf(file.type)) return false
  const trimmed = file.name.trim()
  return trimmed === '' || /^(image|blob)(\.[a-z0-9]+)?$/i.test(trimmed)
}

/**
 * Attachable clipboard files. Clipboard images may arrive with `name === ''` or a
 * synthetic Chromium name (`image.png`); ingest cannot store an unnamed file, so
 * those become `pasted-<HHMMSS>.<ext>` (deduped against names already in the
 * composer too). A real name is kept verbatim (CJK included) — the reserved-name
 * and length guards live in `main/session/ingest.ts`. A nameless file of unknown
 * type is left out: ingest would have to invent an extension, and guessing wrong
 * on a binary is worse than dropping it.
 */
export function pastedFileList(
  files: ArrayLike<File>,
  now: number = Date.now(),
  existingNames?: Iterable<string>,
): File[] {
  const out: File[] = []
  const used = new Set<string>()
  for (const existing of existingNames ?? []) {
    const trimmed = String(existing).trim()
    if (trimmed) used.add(trimmed.toLowerCase())
  }
  const stamp = new Date(now).toTimeString().slice(0, 8).replace(/:/g, '')
  for (const file of Array.from(files)) {
    if (!isGenericClipboardImageName(file)) {
      const trimmed = file.name.trim()
      if (trimmed) {
        used.add(trimmed.toLowerCase())
        out.push(file)
      }
      continue
    }
    const ext = extOf(file.type)
    if (!ext) continue
    const base = `pasted-${stamp}`
    let name = `${base}.${ext}`
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}.${ext}`
    used.add(name.toLowerCase())
    out.push(new File([file], name, { type: file.type, lastModified: now }))
  }
  return out
}
