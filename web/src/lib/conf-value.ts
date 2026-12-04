/**
 * Reads one bash word the way `source` would, as sentryusb_config's
 * shell_word does: quoted and bare runs joined, so `'it'\''s'` (what the Pi
 * writes for `it's`) reads back as `it's`. Stops at the first unquoted
 * blank. `null` for an unterminated quote.
 */
export function shellWord(s: string): string | null {
  let out = ""
  let i = 0
  while (i < s.length) {
    const c = s[i++]
    if (c === " " || c === "\t") break
    if (c === "'") {
      const end = s.indexOf("'", i)
      if (end < 0) return null
      out += s.slice(i, end)
      i = end + 1
    } else if (c === '"') {
      for (;;) {
        if (i >= s.length) return null
        const d = s[i++]
        if (d === '"') break
        if (d === "\\") {
          if (i >= s.length) return null
          const e = s[i++]
          out += "$`\"\\".includes(e) ? e : "\\" + e
        } else {
          out += d
        }
      }
    } else if (c === "\\") {
      if (i >= s.length) return null
      out += s[i++]
    } else {
      out += c
    }
  }
  return out
}

/** The value of an `export KEY=VALUE` line in sentryusb.conf. */
export function unquoteConfValue(raw: string): string {
  const val = raw.trim()
  if (val.startsWith("'") || val.startsWith('"')) {
    const word = shellWord(val)
    if (word !== null) return word
  }
  if (val.length >= 2) {
    if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
      return val.slice(1, -1)
    }
  }
  if (val.length >= 3 && val.startsWith("$'") && val.endsWith("'")) return val.slice(2, -1)
  return val
}
