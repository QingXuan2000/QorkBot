import { generateKeyPairSync } from 'node:crypto'

const supervisorIdentity = process.env.QORKBOT_SUPERVISOR_ID
const { publicKey } = generateKeyPairSync('ed25519')
const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' })

process.send({
  type: 'supervisor.ready', protocolVersion: 1, supervisorIdentity,
  pid: process.pid, publicKey: publicKeyDer.toString('base64'),
})
process.on('message', (message) => {
  process.send({
    type: 'supervisor.challenge_proof', protocolVersion: 1,
    supervisorIdentity, pid: process.pid, nonce: message.nonce, signature: Buffer.alloc(64).toString('base64'),
  })
})
