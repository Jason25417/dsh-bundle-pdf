import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const css = await readFile(new URL('../src/surfaces/client/reader.css', import.meta.url), 'utf8')

test('reader status colours do not fall back to fixed light-theme values', () => {
  // The host defines none of these names, so a literal fallback would always win, in dark mode too.
  assert.doesNotMatch(
    css,
    /var\(--(?:pdf-danger|dsw-alias-(?:text-danger|label-error|label-danger|state-warning-primary)),\s*#/,
  )
  assert.doesNotMatch(css, /[;{]\s*color:\s*#a05a13/)
})
