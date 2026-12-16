import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { WorkerProcessClient } from '../dist/worker/client.js'

const worker = new WorkerProcessClient({
  entryPath: fileURLToPath(new URL('../dist/worker/index.js', import.meta.url)),
  workerIdentity: 'worker-smoke',
})

try {
  await worker.ready()
  const response = await worker.request({
    type: 'execution.prepare', protocolVersion: 1,
    requestId: 'request-smoke', executionId: 'execution-smoke', workerIdentity: 'worker-smoke',
    botId: 'bot-smoke', runId: 'run-smoke', toolCallId: 'tool-call-smoke', purpose: 'tool_attempt',
    permissionProfileId: 'profile-smoke', permissionDigest: 'a'.repeat(64),
    sandboxProfileDigest: 'b'.repeat(64), payload: { tool: 'read' },
  })
  assert.equal(response.type, 'execution.error')
  assert.deepEqual(response.payload, { code: 'native_backend_unavailable' })
  process.stdout.write('Compiled Worker process passed startup, IPC, correlation and fail-closed dispatch.\n')
} finally {
  await worker.close()
}
