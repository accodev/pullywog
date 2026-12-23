import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('Codex Stop emits one plain card per reference and ignores code', { skip: process.platform === 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'pullywog-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = 'a/' + 'pond'.repeat(15)
  const issue = { __typename: 'Issue', number: 7, state: 'OPEN', title: 'Fix pond', url: `https://github.com/${repo}/issues/7` }
  const pr = { ...issue, __typename: 'PullRequest', number: 8, state: 'MERGED', title: 'Add pond', url: `https://github.com/${repo}/pull/8` }
  writeFileSync(join(dir, 'gh'), `#!/bin/sh
echo '${JSON.stringify({ data: { repository: { n7: issue, n8: pr } } })}'
`, { mode: 0o755 })
  const { command } = JSON.parse(readFileSync('codex/hooks.json', 'utf8')).hooks.Stop[0].hooks[0]
  const run = (message: string | null) => execFileSync('sh', ['-c', command], {
    timeout: 5000, input: JSON.stringify({ last_assistant_message: message }), encoding: 'utf8',
    env: { ...process.env, PLUGIN_ROOT: process.cwd(), PATH: dir + ':' + process.env.PATH },
  })
  assert.equal(run(null), '')
  assert.equal(run('`a/b#7` #7'), '')
  const { systemMessage } = JSON.parse(run(`${repo.toUpperCase()}#7 ${repo}#7 [PR](${pr.url})`))
  assert.equal(systemMessage.match(/Fix pond/g)?.length, 1)
  assert.match(systemMessage, /Merged.*#8\nAdd pond/)
  assert.deepEqual(systemMessage.split('\n').filter((line: string) => line.startsWith('https://github.com/')), [issue.url, pr.url])
  assert.doesNotMatch(systemMessage, /\x1b/)
})
