import test from 'node:test'
import assert from 'node:assert/strict'
import { formatOsErrorDetail } from '../src/os-error.js'

test('formatOsErrorDetail maps Linux errno codes to official messages', () => {
  const cases = [
    ['EPERM', 'Operation not permitted (os error 1)'],
    ['ENOENT', 'No such file or directory (os error 2)'],
    ['EACCES', 'Permission denied (os error 13)'],
    ['ENOTDIR', 'Not a directory (os error 20)'],
    ['EISDIR', 'Is a directory (os error 21)'],
    ['EEXIST', 'File exists (os error 17)'],
    ['ENOTEMPTY', 'Directory not empty (os error 39)'],
    ['ELOOP', 'Too many levels of symbolic links (os error 40)'],
    ['EROFS', 'Read-only file system (os error 30)'],
  ]
  for (const [code, expected] of cases) {
    const error = Object.assign(new Error(`${code}: raw Node message, open '/x'`), { code })
    assert.equal(formatOsErrorDetail(error), expected)
  }
})
