import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { baseEnv, ROOT, scratch, Terminal } from './kit.ts'

const home = scratch('codex')
const env = { ...baseEnv(), CODEX_HOME: home, HOME: home, PATH: home + ':' + process.env.PATH }
const repo = join(home, 'marketplace')
for (const path of ['.agents/plugins', '.codex-plugin', 'codex', 'pi', 'package.json']) {
  cpSync(join(ROOT, path), join(repo, path), { recursive: true })
}
const codex = (...args: string[]) => execFileSync('codex', ['plugin', ...args], { env, cwd: home })
codex('marketplace', 'add', repo)
codex('add', 'pullywog@pullywog')

const pr = { __typename: 'PullRequest', number: 30, state: 'MERGED', title: 'Fix pond', url: 'https://github.com/accodev/pullywog/pull/30', additions: 2, deletions: 1, changedFiles: 1 }
writeFileSync(join(home, 'gh'), `#!/bin/sh
echo '${JSON.stringify({ data: { repository: { n30: pr } } })}'
`, { mode: 0o755 })

const text = 'See accodev/pullywog#30.'
const item = { type: 'message', id: 'msg_1', role: 'assistant', content: [{ type: 'output_text', text }] }
const server = createServer((req, res) => {
  req.resume()
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const event of [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', item: { ...item, content: [] } },
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.output_item.done', item },
    { type: 'response.completed', response: { id: 'resp_1', output: [item] } },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
assert(address && typeof address !== 'string')
const term = new Terminal(['codex', '--no-alt-screen', '-m', 'gpt-5.4',
  '-c', 'model_provider="fake"', '-c', 'model_providers.fake.name="Fake"',
  '-c', `model_providers.fake.base_url="http://127.0.0.1:${address.port}/v1"`,
  '-c', 'model_providers.fake.wire_api="responses"', '-c', `projects."${home}".trust_level="trusted"`,
  'Show the pull request'], home, env, 45, 140, 'codex-')
try {
  assert(await term.wait(t => t.includes('1 hook is new') && t.includes('Trust all and continue'), 20, 'review'), term.text())
  term.write('\x1b[B\r')
  assert(await term.wait(t => t.includes(text) && t.includes(pr.title) && /Merged +accodev\/pullywog #30/.test(t) && t.includes('github.com/accodev/pullywog/pull/30'), 30, 'card'), term.text())
} finally {
  await term.stop()
  server.close()
  rmSync(home, { recursive: true, force: true })
}
