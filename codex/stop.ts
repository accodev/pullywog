import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { stripVTControlCharacters } from 'node:util'
import { cardLines } from '../pi/card.ts'
import { findRefs, query, readAnswer } from '../pi/prs.ts'

const { last_assistant_message } = JSON.parse(readFileSync(0, 'utf8'))
const repos = new Map<string, Set<number>>()
// Bound the work and the space taken by a single Stop warning.
let count = 0
for (const { repo, number } of findRefs(last_assistant_message ?? '')) {
  if (!repo || number < 1 || number > 2147483647) continue
  const name = repo.toLowerCase()
  const numbers = repos.get(name) ?? new Set<number>()
  if (numbers.has(number)) continue
  numbers.add(number)
  repos.set(name, numbers)
  if (++count === 3) break
}

const cards: string[] = []
for (const [repo, refs] of repos) {
  const numbers = [...refs]
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', 'graphql', '-f', `query=${query(repo, numbers)}`], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 3000,
  })
  if (result.error) {
    cards.push((result.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'pullywog needs GitHub CLI (gh).' : 'pullywog could not reach GitHub.')
    break
  }
  const { viewer, got } = readAnswer(repo, numbers, { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 })
  for (const { item, error, number } of got) {
    if (error) cards.push(`pullywog could not read ${repo}#${number}. Check gh auth status and repository access.`)
    if (!item) continue
    const lines = cardLines(item, 'card', viewer ?? '')
    cards.push(lines.map(line => stripVTControlCharacters(line).trim()).filter(Boolean).join('\n'))
  }
}
if (cards.length) console.log(JSON.stringify({ systemMessage: cards.join('\n\n') }))
