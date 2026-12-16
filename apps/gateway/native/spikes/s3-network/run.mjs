import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'

const bwrap = '/usr/bin/bwrap'
const curl = '/usr/bin/curl'
const timeoutMs = 5_000
let connections = 0
let unixConnections = 0
const canary = createServer((socket) => {
  connections += 1
  socket.destroy()
})
canary.listen(0, '127.0.0.1')
await once(canary, 'listening')
const port = canary.address().port
const socketPath = join(tmpdir(), `qorkbot-s3-${process.pid}.sock`)
try { unlinkSync(socketPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
const unixCanary = createServer((socket) => {
  unixConnections += 1
  socket.destroy()
})
unixCanary.listen(socketPath)
await once(unixCanary, 'listening')
const descriptorPath = join(tmpdir(), `qorkbot-s3-${process.pid}.fd`)
writeFileSync(descriptorPath, 'synthetic-only')
const inheritedDescriptor = openSync(descriptorPath, 'r')

function sandboxArgs() {
  return [
    '--die-with-parent', '--new-session', '--unshare-all', '--clearenv',
    '--ro-bind', '/usr', '/usr', '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--dir', '/workspace', '--chdir', '/workspace',
    '--setenv', 'PATH', '/usr/bin:/bin',
  ]
}

function runSandbox(args, stdio = 'ignore') {
  return new Promise((resolve, reject) => {
    const child = spawn(bwrap, args, { stdio })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Sandbox boundary probe timed out'))
    }, timeoutMs)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

function runCurl({ proxy = false, target = `http://127.0.0.1:${port}/`, unixSocket } = {}) {
  const args = sandboxArgs()
  if (proxy) {
    const proxyUrl = `http://127.0.0.1:${port}`
    args.push('--setenv', 'http_proxy', proxyUrl, '--setenv', 'https_proxy', proxyUrl)
  }
  args.push(curl, '--silent', '--show-error', '--connect-only', '--connect-timeout', '1', '--max-time', '2')
  args.push('--noproxy', proxy ? '' : '*', target)
  if (unixSocket) args.splice(args.length - 1, 0, '--unix-socket', unixSocket)
  return runSandbox(args)
}

try {
  const directLoopback = await runCurl()
  const proxyLoopback = await runCurl({ proxy: true })
  const externalIp = await runCurl({ target: 'http://1.1.1.1:80/' })
  const hostUnixSocket = await runCurl({ target: 'http://localhost/', unixSocket: socketPath })
  const fdCheckCommand = [
    ...sandboxArgs(), '/bin/sh', '-c',
    'case "$(readlink /proc/self/fd/3 2>/dev/null || true)" in "$1"*) exit 1 ;; *) exit 0 ;; esac',
    'sh', descriptorPath,
  ]
  const closedByDefault = await runSandbox(fdCheckCommand)
  const explicitlyForwarded = await runSandbox(fdCheckCommand, ['ignore', 'ignore', 'ignore', inheritedDescriptor])
  assert.notEqual(directLoopback.code, 0, 'sandbox unexpectedly reached the host loopback canary directly')
  assert.notEqual(proxyLoopback.code, 0, 'sandbox unexpectedly reached the host loopback canary through proxy variables')
  assert.notEqual(externalIp.code, 0, 'sandbox unexpectedly reached the external IP directly')
  assert.notEqual(hostUnixSocket.code, 0, 'sandbox unexpectedly reached the host filesystem Unix socket')
  assert.equal(closedByDefault.code, 0, 'default spawn unexpectedly forwarded the synthetic parent file descriptor')
  assert.equal(explicitlyForwarded.code, 1, 'probe no longer detects an explicitly forwarded extra file descriptor')
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(connections, 0, 'host loopback canary received traffic from the sandbox')
  assert.equal(unixConnections, 0, 'host Unix socket received traffic from the sandbox')
  process.stdout.write('S3 WSL Bubblewrap probe passed: host loopback and Unix socket were unreachable, default spawn did not forward an FD, and direct external access failed; explicit FD forwarding was visible.\n')
} finally {
  closeSync(inheritedDescriptor)
  unlinkSync(descriptorPath)
  await new Promise((resolve) => unixCanary.close(resolve))
  try { unlinkSync(socketPath) } catch (error) { if (error.code !== 'ENOENT') throw error }
  await new Promise((resolve) => canary.close(resolve))
}
