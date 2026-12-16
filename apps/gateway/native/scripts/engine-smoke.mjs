import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'

const binary = process.argv[2]
if (!binary) throw new Error('Pass the compiled Engine binary path.')

function start() {
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], env: {} })
  const lines = []
  const reader = createInterface({ input: child.stdout })
  reader.on('line', (line) => lines.push(line))
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  const nextLine = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Engine response timed out.')), 2_000)
    const onLine = (line) => { clearTimeout(timer); resolve(line) }
    const onExit = (code) => { clearTimeout(timer); reject(new Error(`Engine exited before response (${code}): ${stderr}`)) }
    reader.once('line', onLine)
    child.once('exit', onExit)
  })
  return { child, lines, nextLine }
}

const engine = start()
try {
  assert.deepEqual(JSON.parse(await engine.nextLine()), { type: 'engine.ready', protocolVersion: 1 })
  const launch = JSON.parse(readFileSync(new URL('../protocol-fixtures/execution.launch.json', import.meta.url), 'utf8'))
  const replay = { ...launch, requestId: 'engine-smoke-replay' }
  engine.child.stdin.end(JSON.stringify(launch) + '\n' + JSON.stringify(replay) + '\n')
  const reply = JSON.parse(await engine.nextLine())
  assert.equal(reply.type, 'execution.error')
  assert.equal(reply.requestId, launch.requestId)
  assert.deepEqual(reply.payload, { code: 'tool_unavailable' })
  const [cleanExit] = await new Promise((resolve) => engine.child.once('exit', (...values) => resolve(values)))
  assert.equal(cleanExit, 0)
  assert.equal(engine.lines.length, 2, 'single-use Engine must exit without processing a replay')
} finally {
  if (engine.child.exitCode === null && engine.child.signalCode === null) engine.child.kill('SIGKILL')
}

const oversized = start()
try {
  assert.deepEqual(JSON.parse(await oversized.nextLine()), { type: 'engine.ready', protocolVersion: 1 })
  oversized.child.stdin.end(Buffer.concat([Buffer.alloc(1_048_577, 0x78), Buffer.from('\n')]))
  const [exitCode] = await new Promise((resolve) => oversized.child.once('exit', (...values) => resolve(values)))
  assert.equal(exitCode, 65)
  assert.deepEqual(oversized.lines.map((line) => JSON.parse(line)), [{ type: 'engine.ready', protocolVersion: 1 }])
} finally {
  if (oversized.child.exitCode === null && oversized.child.signalCode === null) oversized.child.kill('SIGKILL')
}

globalThis.process.stdout.write('Rust Engine process passed startup, bounded JSONL, correlation and fail-closed dispatch.\n')
