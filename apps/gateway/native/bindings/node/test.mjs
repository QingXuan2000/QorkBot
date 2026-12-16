import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { nativeBackendStatus, validateSandboxProfile } from './index.js'

const profile = JSON.parse(readFileSync(new URL('../../protocol-fixtures/read-only-sandbox-profile.json', import.meta.url), 'utf8'))

const result = JSON.parse(validateSandboxProfile(JSON.stringify(profile)))
assert.equal(result.enforcement, 'unavailable')
assert.equal(result.profileDigest.length, 64)
assert.equal(result.profileDigest, createHash('sha256').update(JSON.stringify(profile)).digest('hex'))
assert.equal(result.profile.network.mode, 'none')
assert.throws(() => validateSandboxProfile(JSON.stringify({ ...profile, network: { mode: 'full', independentNamespace: false } })), /network_profile_not_isolated/)
assert.equal(nativeBackendStatus(), 'unavailable')
process.stdout.write('Native binding passed: profile validation, digest, error conversion, fail-closed backend status.\n')
