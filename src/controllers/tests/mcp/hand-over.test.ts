// The installed program is a shell script here, and handOver runs in a child bun,
// so stdin and stdout are the real pipes an agent would hold.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODULE = join(import.meta.dir, '../../mcp/hand-over.ts')
const posixTest = test.skipIf(process.platform === 'win32')

let root: string
let program: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'kinfold-hand-over-')))
  program = join(root, 'kinfold')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function writeProgram(body: string, mode = 0o755): void {
  writeFileSync(program, `#!/bin/sh\n${body}\n`)
  chmodSync(program, mode)
}

/** Runs handOver in its own process; it prints a null to stderr and otherwise exits with the program's code. */
function start(): Bun.Subprocess<'pipe', 'pipe', 'pipe'> {
  const script = `const { handOver } = await import(${JSON.stringify(MODULE)})
const code = await handOver(${JSON.stringify(program)}, ${JSON.stringify(join(root, 'data'))})
if (code === null) process.stderr.write('null')
process.exitCode = code ?? 0`
  return Bun.spawn([process.execPath, '-e', script], { env: { PATH: process.env.PATH ?? '', HOME: root }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
}

/** Runs the whole command as the program's entry does: `kinfold mcp`, then an exit with the code it gives. */
function startCommand(): Bun.Subprocess<'pipe', 'pipe', 'pipe'> {
  const script = `const { runKinfold } = await import(${JSON.stringify(join(import.meta.dir, '../../cli/kinfold.ts'))})
const { runMcpServer } = await import(${JSON.stringify(join(import.meta.dir, '../../mcp/server.ts'))})
const mcp = (argv) => runMcpServer(argv, { kind: 'hand-over', program: ${JSON.stringify(program)} })
process.exit(await runKinfold(['mcp'], undefined, { mcp }))`
  return Bun.spawn([process.execPath, '-e', script], { cwd: root, env: { PATH: process.env.PATH ?? '', HOME: root, KINFOLD_DATA_DIR: join(root, 'data'), KINFOLD_DB_KEYSTORE: 'none' }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) return false
    await Bun.sleep(10)
  }
  return true
}

posixTest('the installed program gets the memory folder, the mcp command and the messages', async () => {
  writeProgram('echo "$@"\necho "$KINFOLD_MCP_HANDED_OVER"\ncat')
  const child = start()
  child.stdin.write('{"id":1}\n')
  await child.stdin.end()
  expect(await new Response(child.stdout).text()).toBe(`--data-dir ${join(root, 'data')} mcp\n1\n{"id":1}\n`)
  expect(await child.exited).toBe(0)
})

posixTest('its exit code comes back', async () => {
  writeProgram('exit 7')
  const child = start()
  expect(await child.exited).toBe(7)
})

posixTest('ending the server ends the installed program', async () => {
  const pidFile = join(root, 'pid')
  // exec, so the pid in the file is the one that waits.
  writeProgram(`echo $$ > ${pidFile}.part && mv ${pidFile}.part ${pidFile}\nexec sleep 30`)
  const child = start()
  expect(await until(() => existsSync(pidFile), 10_000)).toBe(true)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  try {
    expect(alive(pid)).toBe(true)
    child.kill('SIGTERM')
    expect(await until(() => !alive(pid), 2_000)).toBe(true)
    await child.exited
  } finally {
    if (alive(pid)) process.kill(pid, 'SIGKILL')
    child.kill('SIGKILL')
  }
})

posixTest('a program that cannot start gives null', async () => {
  writeProgram('echo started', 0o644)
  const child = start()
  await child.stdin.end()
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ stdout, stderr }).toEqual({ stdout: '', stderr: 'null' })
  expect(await child.exited).toBe(0)
})

posixTest('kinfold mcp exits with the installed program\'s code', async () => {
  writeProgram('exit 7')
  expect(await startCommand().exited).toBe(7)
})

posixTest('kinfold mcp serves from its own copy when the installed program cannot start', async () => {
  writeProgram('echo started', 0o644)
  const child = startCommand()
  child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
  await child.stdin.end()
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(JSON.parse(stdout)).toMatchObject({ id: 1 })
  expect(stderr).toContain('hand-over failed, serving from this copy')
  expect(stderr).not.toContain(root)
})

posixTest('a program the system kills as it starts gives null, so the agent still gets an answer', async () => {
  // What macOS does to a program whose bytes no longer match its signature.
  writeProgram('kill -9 $$')
  const child = startCommand()
  child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n')
  await child.stdin.end()
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect(stdout).not.toBe('')
  expect(JSON.parse(stdout)).toMatchObject({ id: 1 })
  expect(stderr).toContain('hand-over failed, serving from this copy')
  expect(await child.exited).toBe(0)
})
