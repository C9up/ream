import { E_BODYPARSER_INVALID_SIZE } from '../errors/codes.js'
import { parse } from '../helpers/bytes.js'

/**
 * Read a size limit (`'1mb'`, `'50 mb'`, `'1.5kb'`, `1024`) into bytes, with
 * the `bytes` grammar every size option of the body parser accepts.
 *
 * Throws on anything it cannot read, or on a negative size. A silent fallback
 * is what turned `limit: '50 mb'` into a 1 MB cap with no word: a limit the
 * application did not set is worse than a boot that refuses to start.
 */
export function parseSize(size: string | number): number {
  const known = READ.get(size)
  if (known !== undefined) return known
  const bytes = parse(size)
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) {
    throw new E_BODYPARSER_INVALID_SIZE([JSON.stringify(size)])
  }
  // The body parser is built for every request and reads the same four limits
  // each time. Only the sizes that were accepted are kept, and the table is
  // bounded: a size that fails is never stored.
  if (READ.size >= READ_LIMIT) READ.clear()
  READ.set(size, bytes)
  return bytes
}

const READ = new Map<string | number, number>()
const READ_LIMIT = 64
