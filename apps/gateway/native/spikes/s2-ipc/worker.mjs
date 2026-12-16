const protocolVersion = 1
const workerId = process.env.QORKBOT_WORKER_ID
const maxPayloadBytes = 256
const seenRequests = new Set()

process.send({
  type: 'worker.ready',
  protocolVersion,
  workerId,
  parentSecretVisible: process.env.QORKBOT_PROBE_SECRET !== undefined,
})

function sendError(request, code) {
  if (!process.connected) return
  process.send({
    type: 'worker.error',
    protocolVersion,
    executionId: typeof request?.executionId === 'string' ? request.executionId : null,
    requestId: typeof request?.requestId === 'string' ? request.requestId : null,
    workerId,
    code,
  })
}

process.on('message', (request) => {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return sendError(null, 'invalid_request')
  if (request.protocolVersion !== protocolVersion) return sendError(request, 'unsupported_protocol_version')
  if (typeof request.executionId !== 'string' || typeof request.requestId !== 'string' || request.workerId !== workerId) {
    return sendError(request, 'identity_mismatch')
  }
  if (seenRequests.has(request.requestId)) return sendError(request, 'duplicate_request')
  seenRequests.add(request.requestId)
  if (request.type !== 'worker.request' || request.operation !== 'echo' || typeof request.payload !== 'string') {
    return sendError(request, 'invalid_request')
  }
  if (Buffer.byteLength(request.payload, 'utf8') > maxPayloadBytes) return sendError(request, 'payload_too_large')

  process.send({
    type: 'worker.response',
    protocolVersion,
    executionId: request.executionId,
    requestId: request.requestId,
    workerId,
    payload: request.payload,
  })
})
