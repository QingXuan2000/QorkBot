import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { assertRunExecutionSettlementSafe } from '../src/modules/execution/settlement-safety.js';
import { NativeReadExecutor } from '../src/modules/execution/native-read-executor.js';
import { GatewayStore } from '../src/modules/store/sqlite-store.js';
import { WorkerPool } from '../src/worker/pool.js';

const engineBinary = fileURLToPath(new URL('../native/bin/qorkbot-engine', import.meta.url));
const workerEntry = fileURLToPath(new URL('../dist/worker/index.js', import.meta.url));
let dataDirectory: string | undefined;
let workspace: string | undefined;
let store: GatewayStore | undefined;
let workerPool: WorkerPool | undefined;


function seedReadScenario(toolName = 'read', toolPath = 'hello.txt', mode?: 'process' | 'gnu', authorized = true,
  mutationContent = 'Atomic update\n') {
  const botId = randomUUID();
  const runId = randomUUID();
  const toolCallId = randomUUID();
  const invocationId = randomUUID();
  const profileId = randomUUID();
  const providerToolCallId = randomUUID();
  const args = toolName === 'bash' ? { command: toolPath, ...(mode ? { mode } : {}) }
    : toolName === 'glob' || toolName === 'grep' ? { pattern: toolPath }
    : toolName === 'write' || toolName === 'edit' ? { path: toolPath, content: mutationContent } : { path: toolPath };
  const requestDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
  const now = Date.now();
  const content = 'Registry-backed isolated read\n';
  writeFileSync(join(workspace!, 'hello.txt'), content, { mode: 0o400 });
  store!.transaction((db) => {
    db.prepare(`INSERT INTO bots(id,name,lifecycle_status,workspace_path,model,active_run_id,current_permission_profile_id,created_at,updated_at)
      VALUES (?,?,'enabled',?,'mock/default',?,?,?,?)`).run(botId, botId, workspace!, runId, profileId, now, now);
    db.prepare('INSERT INTO permission_profiles(id,bot_id,version,profile,created_at) VALUES (?,?,1,?,?)')
      .run(profileId, botId, JSON.stringify({ tools: mode && authorized ? [toolName, 'bash_process'] : [toolName] }), now);
    db.prepare(`INSERT INTO runs(id,bot_id,permission_profile_id,admission_sequence,context_version,status,trigger_type,trigger_snapshot,
      deadline_at,created_at,updated_at) VALUES (?,?,?,1,1,'running','interactive','{}',?,?,?)`)
      .run(runId, botId, profileId, now + 60_000, now, now);
    db.prepare(`INSERT INTO model_invocations(id,run_id,ordinal,provider,model,status,transport_status,usage_status,
      request_digest,request_snapshot,response,created_at) VALUES (?,?,1,'fixture','fixture','completed','succeeded','reported',?,'{}',?,?)`)
      .run(invocationId, runId, 'a'.repeat(64), JSON.stringify({ text: '', toolCalls: [
        { providerToolCallId, name: toolName, arguments: args },
      ] }), now);
    db.prepare(`INSERT INTO tool_calls(id,bot_id,run_id,invocation_id,provider_tool_call_id,ordinal,tool_name,arguments,
      request_digest,status,idempotency_class,created_at,updated_at)
      VALUES (?,?,?,?,?,1,?,?,?,'intent_committed',?,?,?)`)
      .run(toolCallId, botId, runId, invocationId, providerToolCallId, toolName, JSON.stringify(args), requestDigest,
        toolName === 'write' || toolName === 'edit' ? 'conditional_idempotent' : 'read_only', now, now);
    db.prepare(`INSERT INTO messages(id,bot_id,run_id,tool_call_id,model_invocation_id,message_ordinal,role,source,content,
      visibility,content_trust,instruction_authority,provenance,created_at)
      VALUES (?,?,?, ?,?,1,'tool','tool_reference',NULL,'staged','unknown','data','[]',?)`)
      .run(randomUUID(), botId, runId, toolCallId, invocationId, now);
    db.prepare('UPDATE runs SET checkpoint=? WHERE id=?').run(JSON.stringify({ version: 1, runId, phase: 'execute_tool',
      step: 0, invocationId, pendingToolCallId: toolCallId, updatedAt: now }), runId);
  });
  return { botId, runId, toolCallId, args, requestDigest, content };
}

afterEach(async () => {
  if (workerPool) { await workerPool.close(); workerPool = undefined; }
  store?.close();
  store = undefined;
  if (dataDirectory) rmSync(dataDirectory, { recursive: true, force: true });
  if (workspace) rmSync(workspace, { recursive: true, force: true });
  dataDirectory = undefined;
  workspace = undefined;
});

describe('Native read execution through Registry and Receipt adoption', () => {
  const integration = it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry));
  async function bashFixture(command: string, mode: 'process' | 'gnu', authorized = true) {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-bash-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-bash-workspace-'));
    store = await GatewayStore.open(dataDirectory);
    const { runId, toolCallId } = seedReadScenario('bash', command, mode, authorized);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
    return { executor: new NativeReadExecutor(store, dataDirectory, workerPool), runId, toolCallId };
  }

  integration('runs ordinary Bash type queries through the isolated native execution chain', async () => {
    const { executor, runId, toolCallId } = await bashFixture('type echo; type if; type -t echo; type -- printf', 'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'echo is a shell builtin\nif is a shell keyword\nbuiltin\nprintf is a shell builtin\n',
      stderr: '',
      exitCode: 0,
    });
    expect(store!.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
      .toMatchObject({ status: 'succeeded' });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
  }, 45_000);

  integration.each(['process','gnu'] as const)('uses a disposable overlay for %s', async (mode) => {
    const script = mode === 'process'
      ? 'echo hello > out; echo world >> out; cat out | tr a-z A-Z; python3 -c \'import sys;print("diagnostic",file=sys.stderr)\'; exit 7'
      : 'set -o pipefail; a=(hello world); printf "%s\\n" "${a[@]}" >out; tr a-z A-Z <out; echo diagnostic >&2; exit 7';
    const { executor, toolCallId } = await bashFixture(script, mode);
    expect(await executor.execute({ toolCallId })).toMatchObject({ stdout: 'HELLO\nWORLD\n', stderr: 'diagnostic\n', exitCode: 7 });
    expect(existsSync(join(workspace!, 'out'))).toBe(false);
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('applies OMP umask semantics to redirected files and Sandbox child processes', async () => {
    const { executor, toolCallId } = await bashFixture(
      "umask 027; printf x >out; stat -c %a out; sh -c 'umask'; (umask 077; umask); umask",
      'process');
    expect(await executor.execute({ toolCallId })).toMatchObject({ stdout: '640\n0027\n0077\n0027\n', exitCode: 0 });
    expect(existsSync(join(workspace!, 'out'))).toBe(false);
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('prevents noclobber overwrites in the Sandbox', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -C; echo blocked > hello.txt; echo status:$?', 'process');
    expect(await executor.execute({ toolCallId })).toMatchObject({
      stdout: 'status:1\n',
      stderr: 'bash: cannot overwrite existing file\n',
      exitCode: 0,
    });
    expect(readFileSync(join(workspace!, 'hello.txt'), 'utf8')).toEqual('Registry-backed isolated read\n');
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('allows >| to override noclobber inside the Sandbox overlay', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -o noclobber; echo initial > created.txt; echo forced >| created.txt; cat created.txt; [[ $- == *C* ]]; echo flag:$?', 'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'forced\nflag:0\n',
      stderr: '',
      exitCode: 0,
    });
    expect(existsSync(join(workspace!, 'created.txt'))).toBe(false);
    expect(readFileSync(join(workspace!, 'hello.txt'), 'utf8')).toEqual('Registry-backed isolated read\n');
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('checks overlay toolchain availability and discards overwrites', async () => {
    const {executor,toolCallId} = await bashFixture(
      'set -e; git --version; node --version; npm --version; chmod u+w hello.txt; echo changed >hello.txt; cat hello.txt', 'gnu');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({exitCode:0,stdout:expect.stringMatching(/^git version .+\nv\d+.*\n\d+.*\nchanged\n$/)});
    expect(readFileSync(join(workspace!, 'hello.txt'),'utf8')).toEqual('Registry-backed isolated read\n');
  }, 30000);

  integration('passes exported and command-scoped variables into sandboxed child processes', async () => {
    const { executor, toolCallId } = await bashFixture(
      'export QORKBOT_EXPORTED=base; QORKBOT_TEMP=once /usr/bin/env; echo after:${QORKBOT_TEMP-unset}', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('QORKBOT_EXPORTED=base\n');
    expect(result.stdout).toContain('QORKBOT_TEMP=once\n');
    expect(result.stdout).toContain('after:unset\n');
    expect(result.stdout).not.toMatch(/(?:^|\n)(?:HOME|PATH|LANG|PWD)=.*(?:WIN|Windows|Users)/);
  }, 30000);

  integration('applies set -o pipefail to pipeline status inside the sandboxed Bash engine', async () => {
    const { executor, toolCallId } = await bashFixture(
      'false | true; echo default:$?; set -o pipefail; false | true; echo pipefail:$?; set +o pipefail; false | true; echo reset:$?', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'default:0\npipefail:1\nreset:0\n', stderr: '', exitCode: 0 });
  }, 30000);

  integration('evaluates OMP Bash arithmetic in the Native Sandbox shell state', async () => {
    const { executor, toolCallId } = await bashFixture(
      `x=2; y=$((x += 3, x ** 2)); printf 'power:%s:%s\\n' "$x" "$y"; printf 'bits:%s logic:%s ternary:%s\\n' "$((1 << 5 | 3))" "$((0 && 1/0 || 7))" "$((x > 3 ? x : -1))"; a=(4 7); ((a[1]++)); ((a[0] |= 8)); printf 'array:%s:%s\\n' "\${a[0]}" "\${a[1]}"`,
      'process');
    expect(await executor.execute({ toolCallId })).toMatchObject({
      stdout: 'power:5:25\nbits:35 logic:1 ternary:5\narray:12:8\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('exposes OMP-compatible PIPESTATUS through the Native Bash evaluator', async () => {
    const { executor, toolCallId } = await bashFixture(
      `false | true; printf 'pipe:%s,%s scalar:%s len:%s\\n' "\${PIPESTATUS[@]}" "$PIPESTATUS" "\${#PIPESTATUS[@]}"; set -o pipefail; false | true; printf 'pipefail:%s:%s,%s\\n' "$?" "\${PIPESTATUS[@]}"`,
      'process');
    expect(await executor.execute({ toolCallId })).toMatchObject({
      stdout: 'pipe:1,0 scalar:1 len:2\npipefail:1:1,0\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('enforces nounset for shell expansion while preserving fallback and empty-value semantics', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -u; value=; echo "${missing:-fallback}:$value"; set +u; echo "$missing"', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'fallback:\n\n', stderr: '', exitCode: 0 });
  }, 30000);

  integration('enforces errexit while honoring conditional and pipeline exceptions', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -e; false || echo recovered; if false; then echo no; fi; echo after-if; false | true; echo pipeline-safe; set -o pipefail; false | true; echo unreachable', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'recovered\nafter-if\npipeline-safe\n', stderr: '', exitCode: 1 });
  }, 30000);

  integration('accepts the common combined set -euo pipefail form', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -euo pipefail; false || echo recovered; echo after; true && false; echo unreachable', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'recovered\nafter\n', stderr: '', exitCode: 1 });
  }, 30000);

  integration('matches Bash errexit behavior inside command substitutions', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -e; value=$(false; echo substitution-continued); echo "$value"; echo parent-continued; value=$(set -e; false; echo inner-never); echo parent-never', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'substitution-continued\nparent-continued\n', stderr: '', exitCode: 1 });
  }, 30000);

  integration('supports shopt inherit_errexit for command substitutions', async () => {
    const { executor, toolCallId } = await bashFixture(
      'shopt -s inherit_errexit; set -e; value=$(false; echo substitution-never); echo parent-never', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: '', stderr: '', exitCode: 1 });
  }, 30000);

  integration('prints replayable supported shopt settings', async () => {
    const { executor, toolCallId } = await bashFixture(
      'shopt -s nullglob; shopt -p nullglob extglob', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'shopt -s nullglob\nshopt -u extglob\n', stderr: '', exitCode: 1 });
  }, 30000);

  integration('prints replayable supported set options', async () => {
    const { executor, toolCallId } = await bashFixture('set -o; set +o', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result.stdout).toContain('errexit');
    expect(result.stdout).toContain('set +o pipefail');
    expect(result.exitCode).toBe(0);
  }, 30000);

  integration('prints the fixed workspace directory through the Native Host', async () => {
    const { executor, toolCallId } = await bashFixture('pwd; pwd -P; pwd -LP; pwd --', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({
      stdout: '/workspace/bot\n/workspace/bot\n/workspace/bot\n/workspace/bot\n',
      stderr: '',
      exitCode: 0,
    });
  }, 30000);

  integration('sources workspace scripts in the Native Bash shell and restores caller arguments', async () => {
    const { executor, toolCallId } = await bashFixture(
      'set -- caller; source -- init.sh argument; status=$?; helper next; eval \'DYNAMIC=loaded; dynamic() { echo eval:$DYNAMIC:$1; }\'; dynamic value; reference=DYNAMIC; echo indirect:${!reference}; echo checked:${DYNAMIC:?required}; spaced=\'hello world\'; echo transforms:${DYNAMIC@U}:${DYNAMIC@L}:${DYNAMIC@u}:${spaced@Q}; caseform=heLLo; echo caseforms:${caseform^}:${caseform^^}:${caseform,}:${caseform,,}:${caseform~}:${caseform~~}:${caseform^^[hL]}:${caseform,,[L]}; items=(heLLo world); echo indexedcase:${items[0]^^[hL]}:${items[1]^}; let -- \'steps=1\' \'steps++\'; let \'steps==2\'; echo let:$steps:$?; empty=; arr=(first); test -v empty && test -v "arr[0]" && ! test -v "arr[1]"; echo testv:$?; set -eu; [[ $- == *e* && $- == *u* ]]; echo flags:$?; set +e; [[ $- == *e* ]]; echo errexit:$?; set +u; QORK_TEST_A=one; QORK_TEST_B=two; QORK_TEST_ARRAY=(x y); echo names-at:"${!QORK_TEST_@}"; echo names-star:"${!QORK_TEST_*}"; printf "brace:<%s>\n" pre{a,b}{1..2}; set +B; printf "brace-off:<%s>\n" {a,b}; set -B; split_probe() { local IFS=,; csv=alpha,,omega,; set -- $csv; for field in "$@"; do echo "split:<$field>"; done; }; split_probe; echo zero:$0; echo after:$status:$1', 'process');
    writeFileSync(join(workspace!, 'init.sh'), 'echo sourced:$1; helper() { echo helper:$VALUE:$1; }; VALUE=loaded; return 7; echo unreachable\n');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({ stdout: 'sourced:argument\nhelper:loaded:next\neval:loaded:value\nindirect:loaded\nchecked:loaded\ntransforms:LOADED:loaded:Loaded:\'hello world\'\ncaseforms:HeLLo:HELLO:heLLo:hello:HeLLo:HEllO:HeLLo:hello\nindexedcase:HeLLo:World\nlet:2:0\ntestv:0\nflags:0\nerrexit:1\nnames-at:QORK_TEST_A QORK_TEST_ARRAY QORK_TEST_B\nnames-star:QORK_TEST_A QORK_TEST_ARRAY QORK_TEST_B\nbrace:<prea1>\nbrace:<prea2>\nbrace:<preb1>\nbrace:<preb2>\nbrace-off:<{a,b}>\nsplit:<alpha>\nsplit:<>\nsplit:<omega>\nzero:bash\nafter:7:caller\n', stderr: '', exitCode: 0 });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('exposes BASH_SOURCE across sourced scripts and retained functions', async () => {
    const { executor, toolCallId } = await bashFixture(
      'echo main:${BASH_SOURCE[0]}:${#BASH_SOURCE[@]}; source init.sh; helper',
      'process');
    writeFileSync(join(workspace!, 'init.sh'), 'echo source:${BASH_SOURCE[0]}:${BASH_SOURCE[1]}:${#BASH_SOURCE[@]}; helper() { echo function:${BASH_SOURCE[0]}:${BASH_SOURCE[1]}:${#BASH_SOURCE[@]}; }; helper\n');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'main::0\nsource:init.sh::1\nfunction:init.sh:init.sh:2\nfunction:init.sh::1\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('exposes FUNCNAME across nested functions and source frames', async () => {
    const { executor, toolCallId } = await bashFixture(
      'echo main:${FUNCNAME[0]}:${#FUNCNAME[@]}; inline() { echo inline:${FUNCNAME[0]}:${FUNCNAME[1]}:${#FUNCNAME[@]}; }; inline; source init.sh; nested',
      'process');
    writeFileSync(join(workspace!, 'init.sh'), 'echo source:${FUNCNAME[0]}:${#FUNCNAME[@]}; nested() { echo nested:${FUNCNAME[0]}:${FUNCNAME[1]}:${FUNCNAME[2]}:${#FUNCNAME[@]}; }; nested\n');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'main::0\ninline:inline::1\nsource::0\nnested:nested:source::2\nnested:nested:::1\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('exposes BASH_LINENO across nested functions and sourced files', async () => {
    const { executor, toolCallId } = await bashFixture('outer() {\n  source init.sh\n}\nouter\n', 'process');
    writeFileSync(join(workspace!, 'init.sh'),
      'helper() {\n  leaf\n}\nleaf() {\n  echo ${BASH_LINENO[*]}\n}\nhelper\n');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({ stdout: '2 7 2 4\n', stderr: '', exitCode: 0 });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('exposes OMP-compatible LINENO in commands, functions and subshells', async () => {
    const { executor, toolCallId } = await bashFixture(
      `printf 'top:%s\\n' "$LINENO"\nf(){ printf 'function:%s length:%s fallback:%s\\n' "$LINENO" "\${#LINENO}" "\${LINENO:-missing}"; }\nf\n( printf 'subshell:%s\\n' "$LINENO" )`,
      'process');
    expect(await executor.execute({ toolCallId })).toMatchObject({
      stdout: 'top:1\nfunction:2 length:1 fallback:2\nsubshell:4\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('searches the workspace PATH when Bash sourcepath is enabled', async () => {
    const { executor, toolCallId } = await bashFixture(
      'PATH=/workspace/bot/scripts:/usr/bin:/bin; source path-init.sh; echo sourced:$PATH_SOURCE; source -p /workspace/bot/scripts path-init.sh; echo explicit:$PATH_SOURCE; source -p /etc path-init.sh; echo outside:$?; shopt -q sourcepath; echo default:$?; shopt -u sourcepath; source path-init.sh; echo disabled:$?; shopt -s sourcepath; source path-init.sh; echo enabled:$?:$PATH_SOURCE',
      'process');
    mkdirSync(join(workspace!, 'scripts'));
    writeFileSync(join(workspace!, 'scripts', 'path-init.sh'), 'PATH_SOURCE=loaded\n', { mode: 0o400 });
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'sourced:loaded\nexplicit:loaded\noutside:1\ndefault:0\ndisabled:1\nenabled:0:loaded\n',
      stderr: 'source: path-init.sh: file not found\nsource: path-init.sh: cannot open\n',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('applies Bash nullglob through the Native Sandbox glob host', async () => {
    const { executor, toolCallId } = await bashFixture(
      'shopt -s nullglob; set -- __qorkbot_missing_glob_7f64d9*; echo count:$#; shopt -q nullglob; echo option:$?; shopt -u nullglob; set -- __qorkbot_missing_glob_7f64d9*; echo literal:$#:$1',
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'count:0\noption:0\nliteral:1:__qorkbot_missing_glob_7f64d9*\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('expands here-documents through the Native Sandbox Bash host', async () => {
    const { executor, toolCallId } = await bashFixture(
      "value=world; read line <<EOF\nhello $value $(printf there)\nEOF\necho \"$line\"; read -r literal <<'EOF'\n$value\nEOF\necho \"$literal\"; read last <<FIRST <<SECOND\nignored\nFIRST\nselected\nSECOND\necho \"$last\"",
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'hello world there\n$value\nselected\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('runs mapfile callbacks in the current Native Sandbox Bash invocation', async () => {
    const { executor, toolCallId } = await bashFixture(
      "callback(){ if [ \"$1\" = 0 ]; then read -r next; fi; printf 'cb:%s:%s:%s\\n' \"$1\" \"$2\" \"$next\"; }; mapfile -C callback -c1 -t rows <<< $'one\\ntwo\\nthree'; printf 'rows:<%s>\\n' \"${rows[@]}\"; mapfile -u0 -t fdrows <<< $'fd-zero\\nworks'; printf 'fd0:%s:%s\\n' \"${fdrows[0]}\" \"${fdrows[1]}\"",
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'cb:0:one:two\ncb:1:three:two\nrows:<one>\nrows:<three>\nfd0:fd-zero:works\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('aborts Native Bash expansion when failglob finds no workspace match', async () => {
    const { executor, toolCallId } = await bashFixture(
      'shopt -s failglob; echo __qorkbot_missing_glob_7f64d9*; echo unreachable',
      'process');
    await expect(executor.execute({ toolCallId })).rejects.toThrow('bash_glob_no_match');
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('disables pathname expansion with set -f while keeping brace expansion enabled', async () => {
    const { executor, toolCallId } = await bashFixture(
      "set -f; echo item{a,b} *.txt; [[ $- == *f* ]]; echo enabled:$?; set +f; [[ $- == *f* ]]; echo disabled:$?",
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'itema itemb *.txt\nenabled:0\ndisabled:1\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('applies shopt dotglob through the Native Sandbox glob host', async () => {
    const { executor, toolCallId } = await bashFixture(
      "printf 'default:<%s>\\n' *; shopt -s dotglob; printf 'dot:<%s>\\n' *; shopt -u dotglob; printf 'reset:<%s>\\n' *",
      'process');
    writeFileSync(join(workspace!, '.qorkbot-dotglob-hidden'), 'hidden', { mode: 0o400 });
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'default:<hello.txt>\ndot:<.qorkbot-dotglob-hidden>\ndot:<hello.txt>\nreset:<hello.txt>\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('applies shopt globstar through the Native Sandbox glob host', async () => {
    const { executor, toolCallId } = await bashFixture(
      "printf 'default:<%s>\\n' **/*.txt; shopt -s globstar; printf 'recursive:<%s>\\n' **/*.txt; shopt -u globstar; printf 'reset:<%s>\\n' **/*.txt",
      'process');
    mkdirSync(join(workspace!, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(workspace!, 'nested', 'one.txt'), 'one', { mode: 0o400 });
    writeFileSync(join(workspace!, 'nested', 'deep', 'two.txt'), 'two', { mode: 0o400 });
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'default:<nested/one.txt>\nrecursive:<hello.txt>\nrecursive:<nested/deep/two.txt>\nrecursive:<nested/one.txt>\nreset:<nested/one.txt>\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('applies shopt nocaseglob through the Native Sandbox glob host', async () => {
    const { executor, toolCallId } = await bashFixture(
      "printf 'default:<%s>\\n' *.txt; shopt -s nocaseglob; printf 'nocase:<%s>\\n' *.txt; shopt -s extglob; printf 'extglob:<%s>\\n' @(hello|HELLO).txt; shopt -s dotglob; printf 'combined:<%s>\\n' *.txt",
      'process');
    writeFileSync(join(workspace!, 'HELLO.TXT'), 'upper', { mode: 0o400 });
    writeFileSync(join(workspace!, '.Hidden.TXT'), 'hidden', { mode: 0o400 });
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'default:<hello.txt>\nnocase:<HELLO.TXT>\nnocase:<hello.txt>\nextglob:<HELLO.TXT>\nextglob:<hello.txt>\ncombined:<.Hidden.TXT>\ncombined:<HELLO.TXT>\ncombined:<hello.txt>\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('expands the leading tilde only to the Sandbox workspace home', async () => {
    const { executor, toolCallId } = await bashFixture(
      "printf 'home:<%s>\\n' ~; printf 'path:<%s>\\n' ~/hello.txt; cat ~/hello.txt",
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'home:</workspace/bot>\npath:</workspace/bot/hello.txt>\nRegistry-backed isolated read\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('applies shopt nocasematch to shell patterns, regex and parameter replacement', async () => {
    const { executor, toolCallId } = await bashFixture(
      'value=abcABC; shopt -s nocasematch; if [[ AbC == aBc ]]; then echo equal; fi; if [[ AbC =~ a.c ]]; then echo regex; fi; case aBc in ABC) echo case;; esac; echo replace:${value/ABC/X}; shopt -q nocasematch; echo enabled:$?; shopt -u nocasematch; if [[ AbC == aBc ]]; then echo wrong; else echo reset; fi',
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'equal\nregex\ncase\nreplace:XABC\nenabled:0\nreset\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('matches OMP non-TTY read behavior for silent and readline options', async () => {
    const { executor, toolCallId } = await bashFixture(
      `read -rse raw <<< 'a\\ b'; read -Ei seed edited <<< 'line'; read -iattached inline <<< 'attached text'; printf '<%s>|<%s>|<%s>\n' "$raw" "$edited" "$inline"`,
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: '<a\\ b>|<line>|<attached text>\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('supports zero-timeout probes and stdin descriptor reads', async () => {
    const { executor, toolCallId } = await bashFixture(
      `read -t0 ready <<< 'available'; ready_status=$?; printf 'zero:<%s>:<%s>\\n' "$ready_status" "\${ready-unset}"; read -t 0.1 value <<< 'received'; printf 'positive:<%s>\\n' "$value"; read -u0 descriptor <<< 'fd zero'; printf 'fd:<%s>\\n' "$descriptor"`,
      'process');
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'zero:<0>:<unset>\npositive:<received>\nfd:<fd zero>\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('expands simple assignment tilde prefixes through the Sandbox home', async () => {
    const { executor, toolCallId } = await bashFixture(
      "FILE=~/hello.txt; PATH=~/bin:~/sbin; printf 'file:<%s>\\n' \"$FILE\"; cat \"$FILE\"; printf 'path:<%s>\\n' \"$PATH\"; USER=tester; MIXED=~\"$USER\"; printf 'mixed:<%s>\\n' \"$MIXED\"; cd nested; printf 'dirs:<%s>:<%s>\\n' ~+ ~-; cat ~+/hello.txt; cat ~-/hello.txt",
      'process');
    mkdirSync(join(workspace!, 'nested'));
    writeFileSync(join(workspace!, 'nested', 'hello.txt'), 'Nested isolated read\n', { mode: 0o400 });
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'file:</workspace/bot/hello.txt>\nRegistry-backed isolated read\npath:</workspace/bot/bin:/workspace/bot/sbin>\nmixed:<~tester>\ndirs:</workspace/bot/nested>:</workspace/bot>\nNested isolated read\nRegistry-backed isolated read\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('unsets functions separately from variables in the Native Bash engine', async () => {
    const { executor, toolCallId } = await bashFixture(
      'f(){ echo function; }; f=shadow; unset -v f; f; echo variable:${f-unset}; unset -f f; f; echo status:$?', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: 'function\nvariable:unset\nstatus:127\n', exitCode: 0 });
  }, 30000);

  integration('exposes OMP-compatible BASH_ARGC and BASH_ARGV call frames under extdebug', async () => {
    const { executor, toolCallId } = await bashFixture(
      `set -- root; shopt -s extdebug; outer(){ printf 'outer:%s:%s\\n' "\${BASH_ARGC[*]}" "\${BASH_ARGV[*]}"; inner a b; source arg-frame.sh c d; }; inner(){ printf 'inner:%s:%s\\n' "\${BASH_ARGC[*]}" "\${BASH_ARGV[*]}"; }; outer x 'two words'`,
      'process');
    writeFileSync(join(workspace!, 'arg-frame.sh'), `printf 'source:%s:%s\\n' "\${BASH_ARGC[*]}" "\${BASH_ARGV[*]}"\n`);
    const result = await executor.execute({ toolCallId });
    expect(result).toMatchObject({
      stdout: 'outer:2 1:two words x root\ninner:2 2 1:b a two words x root\nsource:2 2 1:d c two words x root\n',
      stderr: '',
      exitCode: 0,
    });
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('resolves command -v and external commands from the shell PATH', async () => {
    const { executor, toolCallId } = await bashFixture(
      'command -v node; command -v echo; command -v missing; echo command-status:$?; command -V missing; echo verbose-status:$?; type -t node; type -P node; PATH=/workspace/bot; node --version; echo restricted-status:$?; PATH=/opt/node/bin:/usr/bin:/bin; node --version', 'process');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result.stdout).toMatch(/^\/opt\/node\/bin\/node\necho\ncommand-status:1\nverbose-status:1\nfile\n\/opt\/node\/bin\/node\nrestricted-status:127\nv\d+\.\d+\.\d+\n$/);
    expect(result.stderr).toContain('missing: not found\n');
    expect(result.exitCode).toBe(0);
  }, 30000);

  integration('keeps cd, relative files, and external process cwd inside the Bot workspace', async () => {
    const { executor, toolCallId } = await bashFixture(
      "cd nested; pwd; cat note.txt; printf 'generated\\n' > written.txt; cat written.txt; node -p 'process.cwd()'; cd -; pwd; cd /workspace/bot/nested; cd ..; pwd; cd; pwd; cd /etc; echo outside-status:$?; pwd; cd link; echo symlink-status:$?; pwd", 'process');
    mkdirSync(join(workspace!, 'nested'));
    writeFileSync(join(workspace!, 'nested', 'note.txt'), 'nested file\n', { mode: 0o400 });
    symlinkSync('/etc', join(workspace!, 'link'), 'dir');
    const result = await executor.execute({ toolCallId });
    if (result.toolName !== 'bash') throw new Error('Expected Bash execution result');
    expect(result).toMatchObject({ stdout: '/workspace/bot/nested\nnested file\ngenerated\n/workspace/bot/nested\n/workspace/bot\n/workspace/bot\n/workspace/bot\n/workspace/bot\noutside-status:1\n/workspace/bot\nsymlink-status:1\n/workspace/bot\n', exitCode: 0 });
    expect(result.stderr).toContain('cd: /etc: no such directory\n');
    expect(result.stderr).toContain('cd: link: no such directory\n');
    expect(existsSync(join(workspace!, 'nested', 'written.txt'))).toBe(false);
  }, 30000);

  integration('limits overlay output without returning partial results', async () => {
    const {executor,toolCallId} = await bashFixture('yes long', 'process');
    await expect(executor.execute({toolCallId})).rejects.toThrow('bash_output_limit');
    expect(workerPool!.activeCount).toBe(0);
  }, 30000);

  integration('requires explicit process permission before prepare', async () => {
    const { executor, toolCallId } = await bashFixture('true', 'gnu', false);
    await expect(executor.execute({toolCallId})).rejects.toThrow('native_bash_process_permission_denied');
    expect(workerPool!.activeCount).toBe(0);
  });

  integration('interrupts running Bash and closes its cgroup', async () => {
    const { executor, toolCallId } = await bashFixture('sleep 12', 'process');
    const controller = new AbortController();
    const pending = executor.execute({toolCallId,signal:controller.signal});
    const timer = setTimeout(() => controller.abort(), 5500);
    try { await expect(pending).rejects.toThrow('bash_cancelled'); }
    finally { clearTimeout(timer); }
    expect(workerPool!.activeCount).toBe(0);
    expect(store!.read(db => db.prepare('SELECT lifecycle_status FROM execution_instances WHERE tool_call_id=?').get(toolCallId)))
      .toMatchObject({lifecycle_status:'stopped'});
  }, 30000);

  integration('applies an authorized single-file write through the persistent mutation Sandbox and Receipt path', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-mutation-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-mutation-workspace-'));
    store = await GatewayStore.open(dataDirectory);
    const content = 'x'.repeat(65_536);
    const { runId, toolCallId } = seedReadScenario('write', 'hello.txt', undefined, true, content);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });

    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).executeMutation({ toolCallId });

    expect(result).toMatchObject({ toolName: 'write', path: 'hello.txt',
      contentDigest: createHash('sha256').update(content).digest('hex'), noOp: false });
    expect(readFileSync(join(workspace, 'hello.txt'), 'utf8')).toBe(content);
    expect(store.read((db) => db.prepare(`SELECT t.status AS toolStatus,e.outcome AS outcome,e.effect_status AS effectStatus,
      r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt FROM tool_calls t
      JOIN execution_instances e ON e.id=t.selected_execution_id
      JOIN execution_receipts r ON r.execution_id=t.selected_execution_id WHERE t.id=?`).get(toolCallId)))
      .toMatchObject({ toolStatus: 'succeeded', outcome: 'succeeded', effectStatus: 'confirmed',
        adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number) });
    const preparedEvidence = store.read((db) => db.prepare(`SELECT ev.payload FROM tool_calls t
      JOIN execution_evidence ev ON ev.execution_id=t.selected_execution_id
      WHERE t.id=? AND ev.source='supervisor' AND ev.evidence_type='resource_prepared'`).get(toolCallId)?.payload);
    expect(JSON.parse(String(preparedEvidence))).toMatchObject({ boundaryVerified: true, singleFileLimitBytes: 65_536 });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    expect(workerPool.activeCount).toBe(0);
  }, 45_000);

  integration('runs OMP-derived printf dynamic width and precision through the Native sandbox', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-printf-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-printf-workspace-'));
    store = await GatewayStore.open(dataDirectory);
    const script = `printf '<%*.*s>|<%-*s>|<%.*s>|%0*d\\n' 8 3 abcdef -6 two -1 full 6 12`;
    const { runId, toolCallId } = seedReadScenario('bash', script);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });

    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });

    expect(result).toMatchObject({ stdout: '<     abc>|<two   >|<full>|000012\n', stderr: '', exitCode: 0 });
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
      .toMatchObject({ status: 'succeeded' });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    expect(workerPool.activeCount).toBe(0);
  }, 30_000);

  integration('runs OMP-derived printf %n byte counts through the Native sandbox', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-printf-n-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-printf-n-workspace-'));
    store = await GatewayStore.open(dataDirectory);
    const { runId, toolCallId } = seedReadScenario('bash', `printf '中%n:%s\\n' count value; printf 'bytes:%s\\n' "$count"; printf 'xx%s%n\\n' one first two second; printf 'counts:%s:%s\\n' "$first" "$second"`);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });

    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });

    expect(result).toMatchObject({ stdout: '中:value\nbytes:3\nxxone\nxxtwo\ncounts:5:5\n', stderr: '', exitCode: 0 });
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
      .toMatchObject({ status: 'succeeded' });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    expect(workerPool.activeCount).toBe(0);
  }, 30_000);

  integration('runs OMP-derived floating printf conversions through the Native sandbox', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-printf-float-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-printf-float-workspace-'));
    store = await GatewayStore.open(dataDirectory);
    const { runId, toolCallId } = seedReadScenario('bash', `printf '%f|%.2e|%g|%#g|%05.1f|%a|%.2a|%10.1A\\n' 1.5 12345.678 0.0000123 1.0 2.345 1.0 3.3 255.0`);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });

    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });

    expect(result).toMatchObject({ stdout: '1.500000|1.23e+04|1.23e-05|1.00000|002.3|0x8p-3|0xd.33p-2|  0XF.FP+4\n', stderr: '', exitCode: 0 });
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
      .toMatchObject({ status: 'succeeded' });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    expect(workerPool.activeCount).toBe(0);
  }, 30_000);

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'runs read-only Bash through the sandbox and adopts a nonzero shell status', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-bash-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { runId, toolCallId } = seedReadScenario('bash', 'i=1; echo $((i+1)); items=(one \'two words\'); printf \'<%s>\\n\' "${items[@]}"; x=abcabc; echo "${x#a*c}"; echo "${x//a/X}"; echo "${x: -2}"; for ((i=1; i<=3; i++)); do echo $i; done; case hello.txt in h*.txt) echo case-matched;; esac; if [[ hello.txt == h*.txt && -n yes ]]; then echo conditional; fi; if [[ hello.txt == \"h*.txt\" ]]; then echo wrong-quote; else echo quote-correct; fi; echo ${missing:=fallback}:$missing; echo *.txt; cat < hello.txt | wc -l; f(){ printf \'<%s>\\n\' "$@"; }; f \'two words\' \'\' tail; x=outer; f(){ local x=inner; echo "$x"; }; f; echo "$x"; f(){ local -a values; values=(one \'two words\'); printf \'<%s>\\n\' "${values[@]}"; }; f; f(){ shift; printf \'<%s>\\n\' "$@"; }; f first \'two words\' tail; f(){ echo returning; return 8; echo wrong; }; f; echo return-status:$?; for i in 1 2 3; do if [ "$i" = 2 ]; then continue; fi; echo loop:$i; done; for i in 1 2; do for j in a b; do echo nested:$i$j; break 2; done; done; echo loop-done; while read -r line; do echo read:$line; done <<< $\'one\\ntwo\\n\'; read -a words <<< \'first second\'; printf \'<%s>\\n\' "${words[@]}"; read -d : delim <<< \'left:right\'; echo delim:$delim; read -N 3 fixed <<< \'abcdef\'; echo exact:$?:$fixed; set -- outer \'two words\'; f(){ set -- inner \'two words\'; printf \'<%s>\\n\' "$@"; }; f ignored; printf \'outer:<%s>\\n\' "$@"; printf \'<%b>\\n\' \'A\\x42\\u0043\'; printf \'<%04d>\\n\' 7; items=(one two three); unset \'items[1]\'; printf \'<%s>\\n\' "${items[@]}"; mapfile -t mapped <<< $\'first\\nsecond\'; printf \'mapped:<%s>\\n\' "${mapped[@]}"; set -- -ab -c value tail; while getopts \'abc:\' option; do printf \'getopt:<%s:%s:%s>\\n\' "$option" "$OPTARG" "$OPTIND"; done; printf \'getopts-end:%s:%s\\n\' "$OPTIND" "$4"; exit 7');
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
        receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ stdout: '2\n<one>\n<two words>\nabc\nXbcXbc\nbc\n1\n2\n3\ncase-matched\nconditional\nquote-correct\nfallback:fallback\nhello.txt\n1\n<two words>\n<>\n<tail>\ninner\nouter\n<one>\n<two words>\n<two words>\n<tail>\nreturning\nreturn-status:8\nloop:1\nloop:3\nnested:1a\nloop-done\nread:one\nread:two\nread:\n<first>\n<second>\ndelim:left\nexact:0:abc\n<inner>\n<two words>\nouter:<outer>\nouter:<two words>\n<ABC>\n<0007>\n<one>\n<three>\nmapped:<first>\nmapped:<second>\ngetopt:<a::1>\ngetopt:<b::2>\ngetopt:<c:value:4>\ngetopts-end:4:tail\n', stderr: '', exitCode: 7 });
      expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
        .toMatchObject({ status: 'succeeded' });
      store.read((db) => assertRunExecutionSettlementSafe(db, runId));
    }, 30_000);

  integration('expands OMP-backed extglob pathname patterns inside the Native workspace boundary', async () => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-extglob-data-'));
    workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-extglob-workspace-'));
    writeFileSync(join(workspace, 'alpha.txt'), 'alpha\n');
    writeFileSync(join(workspace, 'beta.txt'), 'beta\n');
    writeFileSync(join(workspace, 'gamma.log'), 'gamma\n');
    writeFileSync(join(workspace, '.hidden.txt'), 'hidden\n');
    mkdirSync(join(workspace, 'nested'));
    writeFileSync(join(workspace, 'nested', 'alpha.txt'), 'nested alpha\n');
    store = await GatewayStore.open(dataDirectory);
    const script = `shopt -s extglob\nprintf '<%s>\\n' @(alpha|beta).txt\nprintf '<%s>\\n' *.@(txt|log)\nprintf '<%s>\\n' @(.hidden|alpha).txt\nprintf '<%s>\\n' '@(alpha|beta).txt'\nprintf -v stored '%s:%04d' answer 7\nprintf 'stored:<%s>\\n' "$stored"\nitems=(one two)\nprintf -v 'items[1]' '%s' changed\nprintf '<%s>\\n' "\${items[@]}"\nprintf -v items '%s' replaced\nprintf '<%s>\\n' "\${items[@]}"\nx=\n[[ -v x ]] && echo scalar-set\n[[ -v missing ]] || echo scalar-unset\nitems=([2]=value)\nindex=2\n[[ -v items[index] ]] && echo array-index-set\n[[ -v items[1] ]] || echo array-hole\n[[ -v items[@] ]] && echo array-values\n[[ -v items ]] || echo array-name-unset`;
    const actualScript = `${script}\n[[ abc123 =~ ^[a-z]+[0-9]+$ ]] && echo regex-match\npattern='^[0-9]{2}$'; [[ 42 =~ $pattern ]] && echo regex-variable\n[[ a.b =~ "." ]] && echo quoted-regex-match\n[[ foobar =~ (foo)(bar) ]] && printf 'captures:<%s>\\n' "\${BASH_REMATCH[@]}"\n[[ missing =~ (value) ]]; echo captures-after-miss:\${#BASH_REMATCH[@]}\necho -e 'A\\x42\\u0043\\0101'\necho -en 'left\\cright'; printf '|after\\n'`;
    const { runId, toolCallId } = seedReadScenario('bash', actualScript);
    workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
      receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });

    const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
    const reference = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', actualScript], {
      cwd: workspace, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8',
    });

    if (result.toolName !== 'bash') throw new Error(`Expected a Bash result, received ${result.toolName}.`);
    expect(result).toMatchObject({ stdout: '<alpha.txt>\n<beta.txt>\n<alpha.txt>\n<beta.txt>\n<gamma.log>\n<hello.txt>\n<.hidden.txt>\n<alpha.txt>\n<@(alpha|beta).txt>\nstored:<answer:0007>\n<one>\n<changed>\n<replaced>\n<changed>\nscalar-set\nscalar-unset\narray-index-set\narray-hole\narray-values\narray-name-unset\nregex-match\nregex-variable\nquoted-regex-match\ncaptures:<foobar>\ncaptures:<foo>\ncaptures:<bar>\ncaptures-after-miss:0\nABCA\nleft|after\n',
      stderr: '', exitCode: 0 });
    expect(reference.status, reference.stderr).toBe(0);
    expect(result.stdout).toBe(reference.stdout);
    expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
      .toMatchObject({ status: 'succeeded' });
    expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
  }, 45_000);

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'persists a one-shot launch, verifies Supervisor closure and atomically adopts a read-only result', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { runId, toolCallId, content } = seedReadScenario();

      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ content, bytesRead: Buffer.byteLength(content) });
      expect(store.read((db) => db.prepare(`SELECT t.status,t.selected_execution_id AS selectedExecutionId,
          t.current_execution_id AS currentExecutionId,e.launch_status AS launchStatus,e.lifecycle_status AS lifecycleStatus,
          e.outcome,e.effect_status AS effectStatus,r.adopted_at AS adoptedAt,r.spool_deleted_at AS spoolDeletedAt
        FROM tool_calls t JOIN execution_instances e ON e.id=t.selected_execution_id
        JOIN execution_receipts r ON r.execution_id=e.id WHERE t.id=?`).get(toolCallId)))
        .toMatchObject({ status: 'succeeded', selectedExecutionId: result.executionId, currentExecutionId: null,
          launchStatus: 'closed', lifecycleStatus: 'stopped', outcome: 'succeeded', effectStatus: 'none' });
      expect(store.read((db) => db.prepare('SELECT adopted_at AS adoptedAt,spool_deleted_at AS spoolDeletedAt FROM execution_receipts WHERE execution_id=?')
        .get(result.executionId))).toMatchObject({ adoptedAt: expect.any(Number), spoolDeletedAt: expect.any(Number) });
      expect(() => store!.read((db) => assertRunExecutionSettlementSafe(db, runId))).not.toThrow();
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'starts the launch window after waiting for a reusable Worker', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-queue-deadline-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-queue-deadline-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId, content } = seedReadScenario();
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000,
        receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const heldLease = await workerPool.acquire();
      await new Promise((resolve) => setTimeout(resolve, 10_100));
      heldLease.release();

      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ content, bytesRead: Buffer.byteLength(content) });
      expect(store.read((db) => db.prepare('SELECT status FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded' });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'executes and adopts a sandboxed stat result through the real Engine and Receipt path', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-stat-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-stat-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId } = seedReadScenario('stat');

      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ toolName: 'stat', kind: 'file', bytes: Buffer.byteLength('Registry-backed isolated read\n') });
      expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded', logical_result: JSON.stringify({
          bytes: Buffer.byteLength('Registry-backed isolated read\n'), kind: 'file',
        }) });
      expect(store.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?')
        .get(result.executionId))).toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'lists a bounded workspace directory through the real Engine and adopts its Receipt', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-list-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-list-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId } = seedReadScenario('list', '.');
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      const entries = [{ name: 'hello.txt', kind: 'file', bytes: Buffer.byteLength('Registry-backed isolated read\n') }];
      expect(result).toMatchObject({ toolName: 'list', entries });
      expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded', logical_result: JSON.stringify({ entries: [{ bytes: entries[0]!.bytes, kind: entries[0]!.kind, name: entries[0]!.name }] }) });
      expect(store.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(result.executionId)))
        .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'matches a bounded workspace glob through the real Engine and adopts its Receipt', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-glob-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-glob-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId } = seedReadScenario('glob', '**/*.txt');
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      expect(result).toMatchObject({ toolName: 'glob', matches: ['hello.txt'] });
      expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded', logical_result: JSON.stringify({ matches: ['hello.txt'] }) });
      expect(store.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(result.executionId)))
        .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry))(
    'searches workspace text through the real Engine and adopts matching lines', async () => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-grep-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-grep-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const { toolCallId } = seedReadScenario('grep', 'Registry-backed');
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const result = await new NativeReadExecutor(store, dataDirectory, workerPool).execute({ toolCallId });
      const matches = [{ line: 1, path: 'hello.txt', text: 'Registry-backed isolated read' }];
      expect(result).toMatchObject({ toolName: 'grep', matches });
      expect(store.read((db) => db.prepare('SELECT status,logical_result FROM tool_calls WHERE id=?').get(toolCallId)))
        .toEqual({ status: 'succeeded', logical_result: JSON.stringify({ matches }) });
      expect(store.read((db) => db.prepare('SELECT adopted_at,spool_deleted_at FROM execution_receipts WHERE execution_id=?').get(result.executionId)))
        .toMatchObject({ adopted_at: expect.any(Number), spool_deleted_at: expect.any(Number) });
    }, 45_000,
  );

  it.skipIf(process.env.QORKBOT_NATIVE_INTEGRATION !== '1' || !existsSync(engineBinary) || !existsSync(workerEntry)).each(['read', 'bash'])(
    'revokes and closes a prepared %s execution after authorization and before dispatch', async (tool) => {
      dataDirectory = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-cancel-data-'));
      workspace = mkdtempSync(join(tmpdir(), 'qorkbot-native-read-cancel-workspace-'));
      store = await GatewayStore.open(dataDirectory);
      const scenario = tool === 'bash' ? seedReadScenario('bash', 'echo cancelled') : seedReadScenario();
      workerPool = new WorkerPool({ entryPath: workerEntry, maxWorkers: 1, idleTimeoutMs: 60_000, receiptSpoolDirectory: join(dataDirectory, 'execution', 'receipts') });
      const controller = new AbortController();
      let abortChecks = 0;
      const signal = new Proxy(controller.signal, {
        get(target, property, receiver) {
          if (property === 'throwIfAborted') return () => {
            abortChecks++;
            if (abortChecks === 4) controller.abort(new Error('cancel_before_launch'));
            target.throwIfAborted();
          };
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      await expect(new NativeReadExecutor(store, dataDirectory, workerPool).execute({
        toolCallId: scenario.toolCallId, signal,
      })).rejects.toThrow('cancel_before_launch');
      expect(abortChecks).toBe(4);
      expect(store.read((db) => db.prepare(`SELECT e.launch_status AS launchStatus,e.lifecycle_status AS lifecycleStatus,
          e.start_status AS startStatus,e.process_status AS processStatus,e.outcome,t.current_execution_id AS currentExecutionId,
          r.adopted_at AS adoptedAt FROM execution_instances e JOIN tool_calls t ON t.id=e.tool_call_id
          JOIN execution_receipts r ON r.execution_id=e.id WHERE t.id=?`).get(scenario.toolCallId)))
        .toMatchObject({ launchStatus: 'closed', lifecycleStatus: 'not_started', startStatus: 'not_started',
          processStatus: 'not_applicable', outcome: 'not_started', currentExecutionId: expect.any(String), adoptedAt: null });
      expect(workerPool.activeCount).toBe(0);
    }, 45_000,
  );

});
