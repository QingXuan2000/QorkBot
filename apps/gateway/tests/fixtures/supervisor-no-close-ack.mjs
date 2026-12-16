import { generateKeyPairSync, sign } from 'node:crypto';

const supervisorIdentity = process.env.QORKBOT_SUPERVISOR_ID;
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' });
const send = (message) => process.send?.(message);

send({ type: 'supervisor.ready', protocolVersion: 1, supervisorIdentity,
  pid: process.pid, publicKey: publicKeyDer.toString('base64') });

process.on('message', (message) => {
  if (!message || message.supervisorIdentity !== supervisorIdentity || message.protocolVersion !== 1) process.exit(65);
  if (message.type === 'supervisor.challenge') {
    const transcript = Buffer.from(JSON.stringify({ version: 1, supervisorIdentity, pid: process.pid, nonce: message.nonce }));
    send({ type: 'supervisor.challenge_proof', protocolVersion: 1, supervisorIdentity,
      pid: process.pid, nonce: message.nonce, signature: sign(null, transcript, privateKey).toString('base64') });
  } else if (message.type === 'supervisor.challenge_ack') {
    send({ type: 'supervisor.handshake_complete', protocolVersion: 1, supervisorIdentity, nonce: message.nonce });
  } else if (message.type === 'supervisor.shutdown') {
    process.disconnect?.();
    process.exit(0);
  } else {
    process.exit(65);
  }
});
