import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('.', import.meta.url))
const cargo = process.env.CARGO ?? '/home/qingxuanjun/.cargo/bin/cargo'
const output = process.env.CARGO_TARGET_DIR ?? mkdtempSync(join(tmpdir(), 'qorkbot-s2-napi-'))
const addon = join(output, 'release', 'libqorkbot_s2_napi_probe.so')
const loadable = join(output, 'qorkbot-s2-napi.node')
const build = spawnSync(cargo, ['build', '--locked', '--release', '--manifest-path', join(root, 'Cargo.toml')], {
  encoding: 'utf8',
  env: { ...process.env, CARGO_TARGET_DIR: output },
  timeout: 120_000,
  maxBuffer: 8 * 1024 * 1024,
})

try {
  if (build.error) throw build.error
  if (build.status !== 0) {
    throw new Error(`N-API probe build failed (${build.status}):\n${build.stderr}`)
  }
  copyFileSync(addon, loadable)
  const native = await import(`file://${loadable}`)
  const bindings = native.default ?? native.module?.exports
  assert.equal(typeof bindings?.protocolProbe, 'function', 'N-API exports are available through the module default')
  assert.equal(bindings.protocolProbe(1, 'synthetic'), 'probe-v1:synthetic')
  assert.throws(() => bindings.protocolProbe(2, 'synthetic'), /unsupported_protocol_version/)
  assert.throws(() => bindings.protocolProbe(1, 'x'.repeat(257)), /payload_too_large/)
  process.stdout.write('S2 N-API probe passed: addon loaded, Rust/JS values converted, errors mapped.\n')
} finally {
  if (!process.env.CARGO_TARGET_DIR) rmSync(output, { recursive: true, force: true })
}
