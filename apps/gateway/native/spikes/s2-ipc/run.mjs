import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const workerPath = fileURLToPath(new URL('./worker.mjs', import.meta.url))
const workerId = 'probe-worker-1'
process.env.QORKBOT_PROBE_SECRET = 'synthetic-parent-only'

const worker = fork(workerPath, [], {
  stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  env: { NODE_ENV: 'test', QORKBOT_WORKER_ID: workerId },
  serialization: 'json',
})
let stderr = ''
worker.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
let nextMessageId = 0
const pending = new Map()
const timeoutMs = 2_000
let resolveReady
let rejectReady
const readyPromise = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })

function waitForMessage(requestId) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId)
      reject(new Error(`IPC response timed out: ${requestId}`))
    }, timeoutMs)
    pending.set(requestId, {
      resolve: (message) => {
        clearTimeout(timer)
        resolve(message)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
  })
}

function send(request) {
  const response = waitForMessage(request.requestId)
  worker.send(request, (error) => {
    if (error) {
      pending.get(request.requestId)?.reject(error)
      pending.delete(request.requestId)
    }
  })
  return response
}

function rejectPending(error) {
  for (const [requestId, entry] of pending) {
    pending.delete(requestId)
    entry.reject(error)
  }
}

worker.on('message', (message) => {
  if (message.type === 'worker.ready') {
    resolveReady(message)
    return
  }
  const entry = pending.get(message.requestId)
  if (entry) {
    pending.delete(message.requestId)
    entry.resolve(message)
  }
})
worker.on('error', (error) => rejectPending(error))
worker.on('exit', (code, signal) => {
  rejectPending(new Error(`Worker exited before replying (code=${code}, signal=${signal})`))
})

try {
  const readyTimer = setTimeout(() => rejectReady(new Error('Worker startup timed out')), timeoutMs)
  worker.once('error', rejectReady)
  const ready = await readyPromise.finally(() => clearTimeout(readyTimer))
  assert.deepEqual(ready, {
    type: 'worker.ready', protocolVersion: 1, workerId, parentSecretVisible: false,
  })
  assert.notEqual(worker.pid, undefined)

  const request = {
    type: 'worker.request', protocolVersion: 1, executionId: 'exec-1',
    requestId: `req-${++nextMessageId}`, workerId, operation: 'echo', payload: 'synthetic',
  }
  assert.deepEqual(await send(request), {
    type: 'worker.response', protocolVersion: 1, executionId: 'exec-1',
    requestId: request.requestId, workerId, payload: 'synthetic',
  })
  assert.equal(await send(request).then((message) => message.code), 'duplicate_request')

  const wrongVersion = { ...request, requestId: `req-${++nextMessageId}`, protocolVersion: 2 }
  assert.equal(await send(wrongVersion).then((message) => message.code), 'unsupported_protocol_version')
  const wrongIdentity = { ...request, requestId: `req-${++nextMessageId}`, workerId: 'other-worker' }
  assert.equal(await send(wrongIdentity).then((message) => message.code), 'identity_mismatch')
  const exactLimit = { ...request, requestId: `req-${++nextMessageId}`, payload: 'é'.repeat(128) }
  const exactLimitResponse = await send(exactLimit)
  assert.equal(Buffer.byteLength(exactLimitResponse.payload, 'utf8'), 256)
  assert.equal(exactLimitResponse.payload, exactLimit.payload)
  const tooLarge = { ...request, requestId: `req-${++nextMessageId}`, payload: 'x'.repeat(257) }
  assert.equal(await send(tooLarge).then((message) => message.code), 'payload_too_large')

  const exitPromise = new Promise((resolve) => worker.once('exit', (code, signal) => resolve([code, signal])))
  worker.kill('SIGTERM')
  const [code, signal] = await exitPromise
  assert.equal(code, null)
  assert.equal(signal, 'SIGTERM')
  assert.equal(stderr, '')
  process.stdout.write('S2 Node IPC probe passed: version, identity, duplicate, exact payload boundary, secret-free spawn env, termination.\n')
} finally {
  if (worker.exitCode === null && worker.signalCode === null) {
    const exited = new Promise((resolve) => worker.once('exit', resolve))
    worker.kill('SIGKILL')
    await exited
  }
}
