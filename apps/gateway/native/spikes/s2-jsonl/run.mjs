import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = dirname(fileURLToPath(import.meta.url))
const source = join(directory, 'main.rs')
const rustc = process.env.RUSTC ?? '/home/qingxuanjun/.cargo/bin/rustc'
const scratch = mkdtempSync(join(tmpdir(), 'qorkbot-s2-'))
const binary = join(scratch, 'qorkbot-s2-jsonl')

function run(command, args, input) {
  const result = spawnSync(command, args, {
    input,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
    timeout: 5000,
  })
  if (result.error) throw result.error
  return result
}

try {
  const build = run(rustc, [
    '--edition=2021',
    '--target=x86_64-unknown-linux-gnu',
    '-C', 'panic=abort',
    '-C', 'relocation-model=static',
    '-C', 'linker=/usr/bin/ld',
    '-C', 'link-arg=-nostdlib',
    '-C', 'link-arg=-static',
    '-C', 'link-arg=-no-pie',
    '-C', 'link-arg=-e',
    '-C', 'link-arg=_start',
    source,
    '-o', binary,
  ])
  assert.equal(build.status, 0, build.stderr)

  const valid = run(binary, [], '{"type":"probe","protocolVersion":1}\n')
  assert.equal(valid.status, 0, valid.stderr)
  assert.equal(valid.stdout, '{"type":"probe.response","protocolVersion":1,"ok":true}\n')

  const invalid = run(binary, [], '{}\n')
  assert.equal(invalid.status, 2)
  assert.equal(invalid.stdout, '{"type":"probe.error","protocolVersion":1,"code":"invalid_request"}\n')

  const oversized = run(binary, [], `${'x'.repeat(257)}\n`)
  assert.equal(oversized.status, 2)
  assert.equal(oversized.stdout, '{"type":"probe.error","protocolVersion":1,"code":"line_too_large"}\n')

  const empty = run(binary, [], '')
  assert.equal(empty.status, 0)
  assert.equal(empty.stdout, '')

  const sandbox = run('/usr/bin/bwrap', [
    '--die-with-parent', '--unshare-all',
    '--ro-bind', binary, '/probe',
    '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--dir', '/workspace', '--chdir', '/workspace',
    '/probe',
  ], '{"type":"probe","protocolVersion":1}\n')
  assert.equal(sandbox.status, 0, sandbox.stderr)
  assert.equal(sandbox.stdout, valid.stdout)

  process.stdout.write('S2 JSONL probe passed: valid, invalid, oversized, EOF, Bubblewrap.\n')
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
