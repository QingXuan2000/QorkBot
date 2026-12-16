import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(process.argv[2] ?? new URL('..', import.meta.url).pathname)
if (process.platform !== 'linux') throw new Error('Native Gateway artifacts currently target Linux.')
const expectedMachine = { x64: 62, arm64: 183 }[process.arch]
if (!expectedMachine) throw new Error(`Unsupported native target architecture: ${process.arch}`)

function validateElf(path, { executable }) {
  const stat = statSync(path)
  assert.ok(stat.isFile(), `${path} is not a regular file`)
  assert.ok(stat.size > 0, `${path} is empty`)
  if (executable) assert.ok((stat.mode & 0o111) !== 0, `${path} is not executable`)
  const header = readFileSync(path).subarray(0, 20)
  assert.equal(header.length, 20, `${path} has a truncated ELF header`)
  assert.deepEqual([...header.subarray(0, 4)], [0x7f, 0x45, 0x4c, 0x46], `${path} is not ELF`)
  assert.equal(header.readUInt16LE(18), expectedMachine, `${path} targets a different architecture`)
}

validateElf(resolve(root, 'bindings/node/index.node'), { executable: false })
validateElf(resolve(root, 'bin/qorkbot-engine'), { executable: true })
process.stdout.write(`Native artifacts validated for linux-${process.arch}.\n`)
