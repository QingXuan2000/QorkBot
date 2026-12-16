import { readlinkSync } from 'node:fs'
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto'

const workerIdentity = process.env.QORKBOT_WORKER_IDENTITY
const readyKey = generateKeyPairSync('ed25519')
const readyPublicKey = readyKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const responses = {
  'execution.prepare': 'execution.prepared',
  'execution.launch': 'execution.launch_consumed',
  'execution.revoke': 'execution.revoke_ack',
  'execution.stop': 'execution.stop_evidence',
  'execution.mutation_planned': 'execution.mutation_ack',
  'execution.mutation_ack': 'execution.mutation_applied',
  'execution.receipt_available': 'execution.commit_ack',
}
let fixtureSupervisorPrivateKey
let launchConsumed = false
let mutationPending = false

const canonical = (value) => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

function closureEvidence(message, evidenceType, payload) {
  const createdAt = Date.now()
  const unsigned = { version: 1, executionId: message.executionId, evidenceType, createdAt, payload }
  return { ...unsigned, signature: sign(null, Buffer.from(canonical(unsigned)), fixtureSupervisorPrivateKey).toString('base64') }
}

process.on('message', (message) => {
  if (message.type === 'worker.isolation_probe') {
    const unsigned = { version: 1, probeId: 'fixture-probe', createdAt: Date.now(), checks: { fixture: true } }
    const report = { ...unsigned, signature: sign(null, Buffer.from(canonical(unsigned)), readyKey.privateKey).toString('base64') }
    setTimeout(() => process.send({ type: 'worker.isolation_probe_result', requestId: message.requestId, report }), 50)
    return
  }
  const mode = message.payload?.mode
  if (mode === 'timeout') return
  if (mode === 'crash') process.exit(23)
  if (message.type === 'execution.prepare' && typeof message.payload?.fixtureSupervisorPrivateKey === 'string') {
    fixtureSupervisorPrivateKey = createPrivateKey(message.payload.fixtureSupervisorPrivateKey)
    launchConsumed = false
    mutationPending = false
  }
  if (message.type === 'execution.launch') launchConsumed = true
  let inheritedFdMatchesSentinel = false
  if (mode === 'fd-probe' && Number.isSafeInteger(message.payload?.descriptor) && typeof message.payload?.sentinelPath === 'string') {
    try {
      inheritedFdMatchesSentinel = readlinkSync(`/proc/self/fd/${message.payload.descriptor}`) === message.payload.sentinelPath
    } catch { /* Missing descriptor is the expected isolated result. */ }
  }
  const payload = { ...message.payload }
  delete payload.fixtureSupervisorPrivateKey
  let responseType = responses[message.type]
  let responsePayload = payload
  if (message.type === 'execution.launch' && message.payload?.mode === 'mutation-plan') {
    mutationPending = true
    responseType = 'execution.mutation_planned'
    responsePayload = { tool: 'write', relativePath: 'notes.txt', targetIdentityDigest: 'c'.repeat(64),
      beforeContentDigest: 'absent', beforeMetadataDigest: null, afterContentDigest: 'd'.repeat(64),
      afterMetadataDigest: 'e'.repeat(64), protocolVersion: 1 }
  }
  if (message.type === 'execution.mutation_ack' && mutationPending) {
    responseType = 'execution.mutation_applied'
    responsePayload = { planDigest: message.payload.planDigest, receipt: { appliedMarker: true } }
    mutationPending = false
  }
  if (message.type === 'execution.receipt_available' && fixtureSupervisorPrivateKey) {
    const unsigned = { version: 1, executionId: message.executionId, requestId: 'receipt-request', anchorDigest: 'a'.repeat(64),
      profileDigest: 'b'.repeat(64), outcome: 'succeeded', effectStatus: 'none', result: { ok: true }, resultDigest: 'c'.repeat(64),
      evidenceReferences: ['evidence-one', 'evidence-two'], createdAt: Date.now() }
    payload.receipt = { ...unsigned, signature: sign(null, Buffer.from(canonical(unsigned)), fixtureSupervisorPrivateKey).toString('base64') }
  }
  if (message.type === 'execution.stop' && mode === 'signed-stop' && fixtureSupervisorPrivateKey) {
    const shared = { workerIdentity, resourceGroupKey: message.payload.resourceGroupKey ?? 'resource-group-1' }
    payload.evidence = [
      closureEvidence(message, 'launch_gate_closed', { ...shared, authorizationInvalidated: true, noPendingLaunchActions: true }),
      closureEvidence(message, 'resource_group_closed', { ...shared, resourcesClosed: true, systemdUnitInactive: true, processStopped: true }),
      ...(launchConsumed ? [closureEvidence(message, 'process_stopped', { ...shared, processStopped: true })] : []),
    ]
  }
  process.send({
    ...message,
      type: mode === 'wrong-response' ? 'execution.result' : responseType,
    workerIdentity: mode === 'wrong-worker' ? 'forged-worker' : workerIdentity,
    runId: mode === 'wrong-run' ? 'forged-run' : message.runId,
    permissionDigest: mode === 'wrong-digest' ? 'c'.repeat(64) : message.permissionDigest,
    payload: responseType === 'execution.mutation_planned' || responseType === 'execution.mutation_applied'
      ? responsePayload
      : {
        ...responsePayload,
        parentSecretVisible: process.env.QORKBOT_PARENT_SECRET !== undefined,
        inheritedFdMatchesSentinel,
      },
  })
})

process.send({ type: 'worker.ready', protocolVersion: 1, workerIdentity, supervisorIdentity: { deploymentId: 'fixture', backend: 'linux_systemd_bubblewrap',
  hostBootId: 'fixture-boot', supervisorIdentity: 'fixture-supervisor', supervisorPid: process.pid, supervisorStartTime: '1', supervisorPublicKey: readyPublicKey } })
