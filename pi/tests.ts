import { test } from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { readFileSync } from 'node:fs'
import {
  DOT, paint, bandLines, bottomLine, cfHtml, chip, linkFormats, columnsFor, mergeHint, decorate, findRefs, groupOf, keyFor, keysFor, listName, plainCells, pruned, query, refAt, sameList, step, toItem,
  HELP_WIDTH, USAGE, NOBODY, mineOf, quotaLow, QUOTA_FLOOR, type Mine, type Quota, modelNote, noteHandler, claimLabel, LINKS_MAX, parseCommand, unknownLine, helpLines, githubLine, nextCheck, parseRef, withTracked, withoutTracked, readGh, TRACKED_TTL_MS, ERROR_TTL_MS, FAST_MS, MINE_MS, SLOW_MS, GRAPHQL_URL, LIMIT_MS, TOKEN_RETRY_MS, accessLines, classifyAccess, duePolls, entryDelay, githubClient, isDue, nextSched, pollDelay, rateLimit, rateMessage, readAnswer, repoEntries, type Access, type Fetcher, type Sched, type Runner, type Band, type Entry, type Item, type Raw, type Style, type Tracked, toAsk, MAX_PARK_MS,
} from './prs.ts'
import { CARD_WIDTH, accessCard, cardLines, errorCard } from './card.ts'
import { readReport } from './pointer.ts'

const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')
const style: Style = { mark: (s) => s, bold: (s) => s }
const item = (over: Partial<Item> = {}): Item => ({
  kind: 'pr', number: 1319, repo: 'acme/pos-api', title: 'Fix the till rounding', url: 'https://github.com/acme/pos-api/pull/1319',
  state: 'OPEN', author: 'lgreen', when: 'opened 2 days ago', created: new Date(Date.now() - 2 * 86_400_000).toISOString(), checks: { ok: 3, failed: 1, pending: 0, total: 4 },
  additions: 12, deletions: 3, changedFiles: 2, failing: [{ name: 'build', url: 'https://github.com/acme/pos-api/actions/runs/9/job/1' }],
  approvedBy: ['mrossi'], changesBy: [], threads: [{ path: 'a.ts', line: 1 }],
  ...over,
})
const entry = (i: Item): Entry => ({ item: i, at: Date.now(), loading: false })

test('finds owner/repo#N, GitHub URLs and links to them, and skips bare #N, code, other links and headings', () => {
  const md = 'See #12 and acme/shop#58, https://github.com/acme/pos-api/pull/1319, [#1465](https://github.com/acme/pos-api/pull/1465), `#7`, [#8](https://x.y/8), a#9 and ##10'
  assert.deepEqual(findRefs(md).map((f) => [f.repo, f.number, f.url, f.label]), [['acme/shop', 58, false, undefined], ['acme/pos-api', 1319, true, undefined], ['acme/pos-api', 1465, true, '#1465']])
  // A PR title and /pullywog still read the bare number.
  assert.deepEqual(findRefs(md, true).map((f) => f.number), [12, 58, 1319, 1465])
})

// A bare number in a reply is as often a forum post, a step or another project's PR as one of this repo.
test('a bare #N names no repo: no reference, no dot', () => {
  for (const md of ['forum post #1 is pinned', 'step #12', 'Qonto invoice dialog (#2520)', 'closure #1 and #1465']) {
    assert.deepEqual(findRefs(md), [])
    let asked = 0
    assert.equal(decorate(md, () => (asked++, entry(item()))), md)
    assert.equal(asked, 0)
  }
})

test('findRefs never finds a bare #N between plain words', () => {
  const words = fc.array(fc.stringMatching(/^[a-zA-Z0-9,.!?()]{1,8}$/), { maxLength: 6 }).map((w) => w.join(' '))
  fc.assert(fc.property(fc.integer({ min: 0, max: 9_999_999 }), words, words, (number, before, after) => {
    assert.deepEqual(findRefs(`${before} #${number} ${after}`).filter((f) => f.repo === null), [])
    assert.ok(!decorate(`${before} #${number} ${after}`, () => entry(item())).includes(DOT))
  }))
})

test('findRefs reads a markdown link to a PR or issue, with its label as written', () => {
  const name = fc.stringMatching(/^[a-z0-9][a-z0-9.-]{0,11}$/)
  const text = fc.stringMatching(/^[^[\]\n`]{1,20}$/)
  fc.assert(fc.property(name, name, fc.integer({ min: 1, max: 999_999 }), fc.constantFrom('pull', 'issues'), text, (owner, repo, number, kind, label) => {
    const md = `see [${label}](https://github.com/${owner}/${repo}/${kind}/${number}) now`
    const found = findRefs(md)
    assert.deepEqual(found.map((f) => [f.repo, f.number, f.label]), [[`${owner}/${repo}`, number, label]])
    assert.equal(md.slice(found[0]!.start, found[0]!.end), `[${label}](https://github.com/${owner}/${repo}/${kind}/${number})`)
  }))
})

// Replies are free text from a model: random input must neither throw nor shift a reference's offsets.
test('findRefs on random text: every match spans its own reference', () => {
  fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 300 }), (md) => {
    // Leading zeros stay in the text: #007 is number 7.
    for (const f of findRefs(md)) assert.match(md.slice(f.start, f.end), new RegExp(`${f.url ? '/' : '#'}0*${f.number}${f.label ? '\\S*\\)' : ''}$`))
  }))
})

test('findRefs finds owner/repo#N anywhere between plain words', () => {
  const name = fc.stringMatching(/^[a-z0-9][a-z0-9.-]{0,11}$/)
  const words = fc.array(fc.stringMatching(/^[a-zA-Z0-9,.!?]{1,8}$/), { maxLength: 6 }).map((w) => w.join(' '))
  fc.assert(fc.property(name, name, fc.integer({ min: 1, max: 999_999 }), words, words, (owner, repo, number, before, after) => {
    const found = findRefs(`${before} ${owner}/${repo}#${number} ${after}`)
    assert.deepEqual(found.map((f) => [f.repo, f.number]), [[`${owner}/${repo}`, number]])
  }))
})

test('findRefs takes linear time on a reply full of [ or [](', () => {
  for (const unit of ['[', '[](', '[a](b']) {
    const md = unit.repeat(50_000) + ' acme/shop#12'
    const t = performance.now()
    assert.deepEqual(findRefs(md).map((f) => f.number), [12])
    assert.ok(performance.now() - t < 500, `${unit} took ${performance.now() - t} ms`)
  }
})

test('findRefs skips references inside a link, also next to a stray [', () => {
  assert.deepEqual(findRefs('[#1](u) [a [#2](u) a/b#3').map((f) => f.number), [3])
})

test('decorate leaves text alone when no reference is known', () => {
  fc.assert(fc.property(fc.string({ maxLength: 300 }), (md) => assert.equal(decorate(md, () => undefined), md)))
})

test('decorates references with a dot: the state once loaded, hollow while loading, x on error', () => {
  const lookup = (r: { number: number }): Entry | undefined =>
    r.number === 1319 ? entry(item()) : r.number === 5 ? { at: 0, loading: true } : r.number === 6 ? { at: 0, loading: false, error: 'no' } : r.number === 7 ? { at: 0, loading: false, missing: true } : undefined
  const md = 'Merge [#1319](https://github.com/acme/pos-api/pull/1319) after a/b#5, a/b#6, a/b#7 and a/b#8, see https://github.com/acme/pos-api/pull/1319.'
  const out = decorate(md, lookup)
  assert.equal(plain(out), 'Merge ⬤ #1319 after ○ a/b#5, x a/b#6, a/b#7 and a/b#8, see ⬤ acme/pos-api#1319.')
  assert.match(out, /\x1b\[32m⬤\x1b\[39m/)
})

test('finds the decorated reference under the pointer, and nothing in plain text', () => {
  const line = decorate('Merge [#1319](https://github.com/acme/pos-api/pull/1319) or acme/shop#58 next', () => entry(item()))
  const plainLine = plain(line)
  // A link's label names no repo: the labels decorate drew say which PR it is.
  const links = new Map(findRefs('[#1319](https://github.com/acme/pos-api/pull/1319)').map((f) => [f.label!, { repo: f.repo, number: f.number }]))
  assert.deepEqual(refAt(line, plainLine.indexOf('#1319') + 2, links), { repo: 'acme/pos-api', number: 1319 })
  assert.deepEqual(refAt(line, plainLine.indexOf('⬤'), links), { repo: 'acme/pos-api', number: 1319 })
  assert.deepEqual(refAt(line, plainLine.indexOf('shop')), { repo: 'acme/shop', number: 58 })
  assert.equal(refAt(line, plainLine.indexOf('next')), null)
  assert.equal(refAt('the editor holds #1319', 19), null)
  // An OSC 8 link and a wide character keep the columns where the terminal draws them.
  assert.deepEqual(plainCells('\x1b]8;;https://x\x1b\\ab\x1b]8;;\x1b\\界c'), ['a', 'b', '界', ' ', 'c'])
})

test('refAt reads no chip in a word ending in x or ?, nor a bare #N', () => {
  assert.equal(refAt('we fix #1 today', 5), null)
  assert.equal(refAt('why? #1', 4), null)
  assert.equal(refAt('⬤ #1', 2), null)
  assert.deepEqual(refAt('see x a/b#1', 6), { repo: 'a/b', number: 1 })
  assert.equal(refAt('fix a/b#1', 2), null)
})

test('refAt does not read a link label as the prefix of a longer one', () => {
  const links = new Map([['#1', { repo: 'a/b', number: 1 }], ['#12', { repo: 'c/d', number: 12 }]])
  assert.deepEqual(refAt('see ⬤ #12 now', 7, links), { repo: 'c/d', number: 12 })
  assert.equal(refAt('see ⬤ #12 now', 7, new Map([['#1', { repo: 'a/b', number: 1 }]])), null)
  assert.deepEqual(refAt('see ⬤ #1.', 6, links), { repo: 'a/b', number: 1 })
})

test('a label shared by two references draws the second as owner/repo#N, and the map stays bounded', () => {
  const links = new Map()
  const link = (label: string, repo: string, number: number) => findRefs(`[${label}](https://github.com/${repo}/pull/${number})`)[0]!
  assert.equal(claimLabel(links, link('this PR', 'a/b', 1)), 'this PR')
  assert.equal(claimLabel(links, link('this PR', 'a/b', 2)), 'a/b#2')
  assert.equal(claimLabel(links, link('#12', 'a/b', 12)), '#12')
  assert.equal(claimLabel(links, link('#12', 'c/d', 12)), 'c/d#12')
  assert.equal(claimLabel(links, link('this PR', 'a/b', 1)), 'this PR')
  assert.deepEqual(links.get('this PR'), { repo: 'a/b', number: 1 })
  const md = '[this PR](https://github.com/a/b/pull/1) and [this PR](https://github.com/a/b/pull/2)'
  assert.equal(plain(decorate(md, () => entry(item()), (f) => claimLabel(links, f))), '⬤ this PR and ⬤ a/b#2')
  for (let i = 0; i < LINKS_MAX + 10; i++) claimLabel(links, link(`#${i + 100}`, 'e/f', i + 100))
  assert.equal(links.size, LINKS_MAX)
})

test('a link label keeps its code span', () => {
  assert.equal(findRefs('see [`#77`](https://github.com/a/b/pull/77)')[0]!.label, '`#77`')
})

test('reads SGR mouse reports: moves, drags, left clicks, Ctrl+click', () => {
  assert.deepEqual(readReport('\x1b[<35;10;5M'), { kind: 'move', col: 9, row: 4 })
  assert.deepEqual(readReport('\x1b[<51;10;5M'), { kind: 'move', col: 9, row: 4 })
  assert.deepEqual(readReport('\x1b[<32;10;5M'), { kind: 'drag', col: 9, row: 4 })
  assert.deepEqual(readReport('\x1b[<0;10;5M'), { kind: 'down', ctrl: false, col: 9, row: 4 })
  assert.deepEqual(readReport('\x1b[<16;10;5m'), { kind: 'up', ctrl: true, col: 9, row: 4 })
  assert.equal(readReport('\x1b[<2;10;5M')?.kind, 'other')
  assert.equal(readReport('a'), null)
})

test('the card: 66 cells a row on the gray fill, with the facts and links of the Claude Code card', () => {
  const lines = cardLines(item(), 'card', 'me')
  const text = lines.map((l) => plain(l.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '')))
  assert.ok(text.every((l) => l.length === CARD_WIDTH))
  assert.match(text[1]!, /^ {2} Open {3}acme\/pos-api #1319/)
  assert.match(text[2]!, /Fix the till rounding/)
  assert.match(text[3]!, /@lgreen · opened 2 days ago · \+12 −3 · 2 files/)
  assert.match(text[4]!, /✓ 3 of 4 checks · x build/)
  assert.match(text[5]!, /✓ approved by @mrossi/)
  assert.match(text[6]!, /1 open review thread/)
  assert.match(lines.join(''), /\x1b\]8;;https:\/\/github\.com\/acme\/pos-api\/pull\/1319\/checks\x1b\\/)
  const github = cardLines(item({ head: 'fix/till', base: 'main' }), 'github', 'mrossi').map((l) => plain(l.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '')))
  assert.match(github[4]!, /fix\/till → main/)
  assert.match(github[6]!, /opened by @lgreen · ✓ you approved · x 3 of 4 checks/)
  assert.match(plain(errorCard('Could not resolve')[1]!), /Could not resolve/)
})

test('queries every number of a repo in one request, with the review requests', () => {
  const q = query('acme/pos-api', [1, 2])
  assert.match(q, /repository\(owner: "acme", name: "pos-api"\)/)
  assert.match(q, /n1: issueOrPullRequest\(number: 1\)/)
  assert.match(q, /n2: issueOrPullRequest\(number: 2\)/)
  assert.match(q, /reviewRequests/)
})

test('reads a PR: draft state, check counts, failing runs and requested reviewers', () => {
  const raw: Raw = {
    __typename: 'PullRequest', number: 7, title: 't', url: 'u', state: 'OPEN', isDraft: true, author: { login: 'me' },
    statusCheckRollup: { contexts: { totalCount: 3, checkRunCountsByState: [{ state: 'SUCCESS', count: 1 }, { state: 'FAILURE', count: 1 }],
      nodes: [{ __typename: 'CheckRun', name: 'build', conclusion: 'FAILURE', detailsUrl: 'https://github.com/a/b/actions/runs/99/job/1' }] } },
    reviewRequests: { nodes: [{ requestedReviewer: { login: 'you' } }, { requestedReviewer: {} }] },
  }
  const i = toItem('a/b', raw)
  assert.equal(i.state, 'DRAFT')
  assert.deepEqual(i.checks, { ok: 1, failed: 1, pending: 1, total: 3 })
  assert.deepEqual(i.failing, [{ name: 'build', url: 'https://github.com/a/b/actions/runs/99/job/1' }])
  assert.deepEqual(i.requested, ['you'])
  assert.equal(toItem('a/b', { __typename: 'Issue', number: 1, title: 't', url: 'u', state: 'CLOSED', stateReason: 'NOT_PLANNED' }).state, 'NOT_PLANNED')
})

test('groups: needs you, waiting, done', () => {
  assert.equal(groupOf(item({ requested: ['me'] }), 'me'), 0)
  assert.equal(groupOf(item({ author: 'me' }), 'me'), 0) // its checks fail
  assert.equal(groupOf(item({ author: 'me', checks: { ok: 1, failed: 0, pending: 0, total: 1 } }), 'me'), 1)
  assert.equal(groupOf(item(), 'me'), 1)
  assert.equal(groupOf(item({ state: 'MERGED' }), 'me'), 2)
  assert.equal(groupOf(undefined, 'me'), 1)
})

test('a chip is the marker, dot, number and title, nothing more; loading and failed ones keep their glyph', () => {
  const c = chip({ repo: 'acme/pos-api', number: 1319 }, entry(item()), true, style)
  assert.equal(plain(c.text), `▎⬤ #1319 ${item().title}`)
  assert.equal(c.cells, plain(c.text).length)
  assert.equal(plain(chip({ repo: 'a/b', number: 1 }, entry(item()), false, style, 6).text), ' ⬤ #1 Fix t…')
  assert.equal(plain(chip({ repo: 'a/b', number: 4 }, { at: 0, loading: false, error: 'boom' }, false, style).text), ' × #4')
  assert.equal(plain(chip({ repo: 'a/b', number: 5 }, { at: 0, loading: true }, false, style).text), ' ○ #5')
})

test('each column is as wide as its longest chip and a gap of 3; titles are cut to fit the row', () => {
  assert.deepEqual(columnsFor([[{ cells: 20, title: 10 }, { cells: 12, title: 4 }], [{ cells: 25, title: 15 }]], 100), { widths: [28, 12], title: 15 })
  const tight = columnsFor([[{ cells: 40, title: 30 }, { cells: 40, title: 30 }]], 60)
  assert.ok(tight.widths.reduce((n, w) => n + w, 0) <= 60)
  assert.equal(columnsFor([[{ cells: 40, title: 30 }]], 5).title, 8)
})

test('a ⇡ on the viewer\'s own PR: green ready, yellow unstable, none once merged; it survives a cut title', () => {
  const pr = { __typename: 'PullRequest', number: 7, title: 't', url: 'u', state: 'OPEN', author: { login: 'me' } } as Raw
  assert.equal(toItem('a/b', { ...pr, mergeStateStatus: 'UNSTABLE' }).mergeState, 'UNSTABLE')
  assert.equal(toItem('a/b', { ...pr, mergeStateStatus: null }).mergeState, undefined)
  const hint = (over: Partial<Item>, viewer = 'me') => mergeHint(item({ author: 'me', ...over }), viewer)
  assert.equal(hint({ mergeState: 'CLEAN' }), 'ready')
  assert.equal(hint({ mergeState: 'HAS_HOOKS' }), 'ready')
  assert.equal(hint({ mergeState: 'UNSTABLE' }), 'unstable')
  assert.equal(hint({ state: 'MERGED', mergeState: 'UNKNOWN' }), undefined)
  assert.equal(hint({ mergeState: 'DIRTY' }), 'conflicts')
  assert.equal(hint({ mergeState: 'DIRTY' }, 'someone'), undefined)
  assert.equal(hint({ mergeState: 'DIRTY' }, ''), undefined)
  assert.equal(hint({ state: 'MERGED', mergeState: 'DIRTY' }), undefined)
  for (const m of ['BLOCKED', 'BEHIND', 'UNKNOWN', undefined]) assert.equal(hint({ mergeState: m }), undefined)
  assert.equal(hint({ state: 'DRAFT', mergeState: 'UNSTABLE' }), undefined)
  assert.equal(hint({ state: 'CLOSED', mergeState: 'CLEAN' }), undefined)
  assert.equal(hint({ kind: 'issue', mergeState: 'CLEAN' }), undefined)
  assert.equal(hint({ mergeState: 'UNSTABLE' }, 'someone'), undefined)
  assert.equal(hint({ state: 'MERGED' }, 'someone'), undefined)
  assert.equal(hint({ mergeState: 'CLEAN' }, ''), undefined)
  const mark = (over: Partial<Item>) => chip({ repo: 'a/b', number: 1 }, entry(item({ author: 'me', ...over })), false, style, Infinity, 'me').text
  assert.match(mark({ mergeState: 'UNSTABLE' }), /\x1b\[33m ⇡\x1b\[39m/)
  assert.doesNotMatch(mark({ state: 'MERGED' }), /⇡/)
  assert.match(mark({ mergeState: 'DIRTY' }), /\x1b\[31m ⇞\x1b\[39m/)
  assert.equal(plain(chip({ repo: 'a/b', number: 1 }, entry(item({ author: 'me', mergeState: 'DIRTY' })), false, style, 6, 'me').text), ' ⬤ #1 Fix t… ⇞')
  assert.doesNotMatch(chip({ repo: 'a/b', number: 1 }, entry(item({ author: 'me', mergeState: 'DIRTY' })), false, style, Infinity, 'other').text, /⇞/)
  const mine = item({ author: 'me', mergeState: 'CLEAN' })
  const c = chip({ repo: 'a/b', number: 61 }, entry(mine), true, style, Infinity, 'me')
  assert.equal(plain(c.text), `▎⬤ #61 ${mine.title} ⇡`)
  assert.equal(c.cells, plain(c.text).length)
  assert.match(c.text, /\x1b\[32m ⇡\x1b\[39m/)
  assert.equal(plain(chip({ repo: 'a/b', number: 61 }, entry(mine), false, style, 6, 'me').text), ' ⬤ #61 Fix t… ⇡')
  assert.equal(plain(chip({ repo: 'a/b', number: 61 }, entry(mine), false, style, Infinity, 'other').text), ` ⬤ #61 ${mine.title}`)
  // In the band: the ⇡ counts in the columns, and no line passes the width.
  const own = (n: number) => item({ number: n, author: 'me', mergeState: 'CLEAN', title: 'A rather long title for this pull request' })
  const many = [1, 2, 3, 4, 5].map((number) => ({ repo: 'a/b', number }))
  for (const w of [30, 60, 80, 120]) {
    const { lines } = bandLines({ tracked: many, lookup: (t) => entry(own(t.number)), viewer: 'me', selected: null, armed: null, folded: false, perRow: 3, focused: false }, w, style)
    for (const l of lines) assert.ok(plain(l).length <= w, `${plain(l).length} at ${w}`)
    assert.ok(lines.slice(2, -1).every((l) => plain(l).trimEnd().endsWith('⇡')))
  }
})

test('the band never draws wider than the terminal', () => {
  const cells = (b: Band, w: number) => bandLines(b, w, style).lines.map((l) => plain(l).length)
  const mine = { ...band(), viewer: 'someone' }
  for (const w of [20, 30, 40, 80, 120]) {
    for (const over of [{}, { perRow: 6 }, { selected: keyFor('acme/pos-api', 1319) }, { selected: keyFor('acme/pos-api', 1319), focused: true, armed: keyFor('acme/pos-api', 1319) }]) {
      for (const n of cells({ ...mine, ...over }, w)) assert.ok(n <= w, `${n} cells at width ${w}`)
    }
  }
  // Six to a row do not fit 80 columns: fewer go on a row, titles keep 8 cells.
  const many = [1, 2, 3, 4, 5, 6].map((number) => ({ repo: 'a/b', number }))
  const six = bandLines(band({ perRow: 6, tracked: many, lookup: (t) => entry(item({ number: t.number })) }), 80, style).lines.map(plain)
  assert.ok(six.length > 4)
  for (const l of six) assert.ok(l.length <= 80)
  // At 80 columns, a selected PR keeps its ways out; armed at 120, the long label fits on the row.
  const at80 = plain(bottomLine(band({ selected: keyFor('acme/pos-api', 1319), focused: true, viewer: 'x' }), 78, style))
  assert.equal(at80.length, 78)
  assert.match(at80, / · x: remove · esc: back ┈*$/)
  assert.doesNotMatch(at80, /c: copy link/)
  const armed = plain(bandLines(band({ selected: keyFor('acme/pos-api', 1319), focused: true, armed: keyFor('acme/pos-api', 1319), viewer: 'x' }), 120, style).lines.at(-1)!)
  assert.equal(armed.length, 120)
  assert.match(armed, /a: press again to approve/)
  assert.match(armed, /esc: back/)
})

const tracked: Tracked[] = [{ repo: 'acme/pos-api', number: 1319 }, { repo: 'acme/pos-api', number: 1400 }, { repo: 'acme/pos-api', number: 1500 }]
const items: Record<number, Item> = {
  1319: item(),
  1400: item({ number: 1400, requested: ['me'] }),
  1500: item({ number: 1500, state: 'MERGED' }),
}
const band = (over: Partial<Band> = {}): Band => ({
  tracked, lookup: (t) => entry(items[t.number]!), viewer: 'me', selected: null, armed: null, folded: false, perRow: 3, focused: false, ...over,
})

test('the band: the dotted top line with the count and [-], the chips one cell in, a bare bottom line', () => {
  const { lines, hits } = bandLines(band(), 120, style)
  const shown = lines.map(plain)
  assert.equal(shown[0], '')
  assert.match(shown[1]!, /^  ┈┈ tracked prs · 3 · 1 need you ┈+ \[-]$/)
  assert.equal(shown[1]!.length, 120)
  assert.match(lines[1]!, /\x1b\[33m · 1 need you\x1b\[39m/)
  assert.equal(shown.length, 4)
  assert.ok(shown[2]!.startsWith('  ⬤ #1400 '))
  assert.equal(shown[3], `  ${'┈'.repeat(118)}`)
  assert.deepEqual(hits.map((h) => h.target), ['bar', keyFor('acme/pos-api', 1400), keyFor('acme/pos-api', 1319), keyFor('acme/pos-api', 1500)])
  // Tight columns: each is its longest chip and a gap of 3.
  const w = ` ⬤ #1400 ${item().title}`.length + 3
  assert.deepEqual(hits[1], { row: 2, from: 1, to: 1 + w, target: keyFor('acme/pos-api', 1400) })
  assert.equal(shown[2]!.indexOf('⬤ #1319'), 1 + w + 1)
  const none = bandLines(band({ lookup: (t) => entry(items[t.number]!.number === 1400 ? item({ number: 1400 }) : items[t.number]!) }), 120, style)
  assert.match(plain(none.lines[1]!), /^  ┈┈ tracked prs · 3 ┈+ \[-]$/)
})

test('folded, the band is the top line with [+]; selecting changes only the bottom line', () => {
  const folded = bandLines(band({ folded: true }), 120, style).lines.map(plain)
  assert.equal(folded.length, 2)
  assert.match(folded[1]!, /\[\+]$/)
  const before = bandLines(band(), 120, style).lines
  const after = bandLines(band({ selected: keyFor('acme/pos-api', 1319) }), 120, style).lines
  assert.equal(after.length, before.length)
  assert.equal(plain(after.at(-1)!).length, 120)
  const bottom = plain(bandLines(band({ selected: keyFor('acme/pos-api', 1319) }), 140, style).lines.at(-1)!)
  assert.match(bottom, /^  ┈┈ #1319 lgreen · 2d · ✗ 1 of 4 checks failed · a: approve · r: request changes · f: re-run failed · o: open · c: copy link · x: remove ┈+$/)
  assert.match(plain(bandLines(band({ selected: keyFor('acme/pos-api', 1319), focused: true }), 150, style).lines.at(-1)!), / · x: remove · esc: back ┈+$/)
  assert.match(plain(bandLines(band({ selected: keyFor('acme/pos-api', 1319) }), 120, style).lines[2]!), /▎⬤ #1319/)
  // Too narrow for it all: the checks shorten to a count in their color, then the author and age go.
  const narrow = bottomLine(band({ selected: keyFor('acme/pos-api', 1319) }), 121, style)
  assert.equal(plain(narrow).length, 121)
  assert.match(plain(narrow), /^┈┈ #1319 lgreen · 2d · ✗ 1\/4 · a: approve .* x: remove ┈+$/)
  assert.match(narrow, /\x1b\[31m✗ 1\/4\x1b\[39m/)
  assert.match(plain(bottomLine(band({ selected: keyFor('acme/pos-api', 1319) }), 112, style)), /^┈┈ #1319 lg… · ✗ 1\/4 · a: approve/)
  assert.match(plain(bottomLine(band({ selected: keyFor('acme/pos-api', 1319) }), 106, style)), /^┈┈ #1319 ✗ 1\/4 · a: approve/)
  const keys = keysFor(band({ selected: keyFor('acme/pos-api', 1319), focused: true }))
  assert.deepEqual(keys, ['a approve', 'r request changes', 'f re-run failed', 'o open', 'c copy link', 'x remove', 'esc back'])
  assert.deepEqual(keysFor(band({ selected: keyFor('acme/pos-api', 1319), armed: keyFor('acme/pos-api', 1319) }))[0], 'a press again to approve')
})

test('the bottom line words the checks: passed, running, or nothing', () => {
  const one = (checks?: Item['checks']) => plain(bottomLine(band({ selected: keyFor('acme/pos-api', 1319), lookup: () => entry(item({ checks })) }), 140, style))
  assert.match(one({ ok: 2, failed: 0, pending: 0, total: 2 }), /lgreen · 2d · ✓ checks passed · a: approve/)
  assert.match(one({ ok: 1, failed: 0, pending: 1, total: 2 }), /2d · ◌ checks running · a: /)
  assert.match(one(undefined), /lgreen · 2d · a: approve/)
  assert.match(plain(bottomLine(band({ selected: keyFor('acme/pos-api', 1319), lookup: () => ({ at: 0, loading: true }) }), 60, style)), /^┈┈ #1319 · x: remove ┈+$/)
})

test('arrows step through the chips in the order the band draws them', () => {
  const b = band()
  assert.equal(step(b, 1), keyFor('acme/pos-api', 1400))
  assert.equal(step({ ...b, selected: keyFor('acme/pos-api', 1400) }, 1), keyFor('acme/pos-api', 1319))
  assert.equal(step({ ...b, selected: keyFor('acme/pos-api', 1500) }, 1), keyFor('acme/pos-api', 1500))
  assert.equal(step({ ...b, tracked: [] }, 1), null)
})

test('one list per repo, per folder outside git, or per session with sharing off; idle lists go', () => {
  assert.equal(listName(true, 's1', 'acme/pos-api', 'C:/x'), 'repo.acme/pos-api')
  assert.equal(listName(true, 's1', null, 'C:/x'), 'dir.C:/x')
  assert.equal(listName(false, 's1', 'acme/pos-api', 'C:/x'), 'session.s1')
  const now = Date.now()
  const lists = { a: { at: now, items: [] }, b: { at: now - TRACKED_TTL_MS - 1, items: [] }, c: { at: 0, items: [] } }
  assert.deepEqual(Object.keys(pruned(lists, 'c', now)), ['a', 'c'])
})

test('a change applies to the list as stored, so another session\'s removal stays removed', () => {
  // This session still holds 1319, which another session removed: tracking 1500 keeps it removed.
  const stored = [{ repo: 'acme/pos-api', number: 1400 }]
  assert.deepEqual(withTracked(stored, { repo: 'acme/pos-api', number: 1500 }).map((t) => t.number), [1400, 1500])
  assert.deepEqual(withTracked(stored, { repo: 'ACME/pos-api', number: 1400 }), stored)
  assert.deepEqual(withoutTracked(tracked, keyFor('acme/pos-api', 1400)).map((t) => t.number), [1319, 1500])
  assert.equal(sameList(tracked, [...tracked]), true)
})

test('CF_HTML offsets count UTF-8 bytes', () => {
  const html = cfHtml('<a href="u">ä</a>')
  const at = (name: string) => Number(new RegExp(`${name}:(\\d+)`).exec(html)![1])
  const bytes = Buffer.from(html, 'utf8')
  assert.equal(bytes.subarray(at('StartFragment'), at('EndFragment')).toString('utf8'), '<a href="u">ä</a>')
  assert.equal(at('EndHTML'), bytes.length)
})

test('names a GitHub error page from gh\'s stderr, never the JSON parse error', () => {
  const page = '<html>\r\n<head><title>502 Bad Gateway</title></head></html>'
  assert.deepEqual(readGh(page, 'gh: HTTP 502\n', 1), { error: 'GitHub sent no data (gh: HTTP 502)' })
  assert.deepEqual(readGh(page, '', 0), { error: 'GitHub sent no data (gh exited 0)' })
  assert.deepEqual(readGh('{"data":{}}', '', 0), { body: { data: {} } })
})

test('a known answer waits for its repo\'s turn; an unknown repo is due at once', () => {
  assert.equal(isDue(undefined, 0), true)
  const s: Sched = { at: 1_000, delay: FAST_MS, print: '', errors: 0 }
  assert.equal(isDue(s, 1_000 + FAST_MS - 1), false)
  assert.equal(isDue(s, 1_000 + FAST_MS), true)
})

test('pollDelay: 10 s while a PR is busy, 5 min once settled, never for a merged one', () => {
  const at = { at: 0, loading: false }
  const e = (over: Partial<Item>) => ({ ...at, item: item({ checks: { ok: 1, failed: 0, pending: 0, total: 1 }, review: 'APPROVED', mergeState: 'CLEAN', ...over }) })
  assert.equal(entryDelay(e({}), NOBODY), SLOW_MS)
  assert.equal(entryDelay(e({ checks: { ok: 1, failed: 0, pending: 1, total: 2 } }), NOBODY), FAST_MS)
  assert.equal(entryDelay(e({ mergeState: 'UNKNOWN' }), NOBODY), FAST_MS)
  assert.equal(entryDelay(e({ mergeState: undefined }), NOBODY), SLOW_MS)
  assert.equal(entryDelay(e({ review: 'REVIEW_REQUIRED' }), NOBODY), FAST_MS)
  assert.equal(entryDelay(e({ state: 'DRAFT', mergeState: 'UNKNOWN' }), NOBODY), FAST_MS)
  assert.equal(entryDelay(e({ state: 'MERGED', mergeState: 'UNKNOWN' }), NOBODY), Infinity)
  assert.equal(entryDelay(e({ state: 'CLOSED', mergeState: 'UNKNOWN' }), NOBODY), SLOW_MS)
  assert.equal(entryDelay(e({ kind: 'issue', review: 'REVIEW_REQUIRED' }), NOBODY), SLOW_MS)
  assert.equal(entryDelay({ ...at, error: 'x' }, NOBODY), ERROR_TTL_MS)
  assert.equal(entryDelay({ ...at, missing: true }, NOBODY), Infinity)
  assert.equal(pollDelay([e({}), e({ mergeState: 'UNKNOWN' }), e({ state: 'MERGED' })], NOBODY), FAST_MS)
  assert.equal(pollDelay([e({}), e({ state: 'MERGED' })], NOBODY), SLOW_MS)
  assert.equal(pollDelay([e({ state: 'MERGED' })], NOBODY), Infinity)
})

test('a busy repo that does not change backs off to 5 min; a change brings it back to 10 s; errors back off too', () => {
  const at = { at: 0, loading: false }
  const waiting = [{ ...at, item: item({ review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', checks: { ok: 1, failed: 0, pending: 1, total: 2 } }) }]
  const delays: number[] = []
  let s: Sched | undefined
  for (let i = 0; i < 7; i++) delays.push((s = nextSched(s, waiting, false, i, NOBODY)).delay)
  assert.deepEqual(delays, [FAST_MS, 2 * FAST_MS, 4 * FAST_MS, 8 * FAST_MS, 16 * FAST_MS, SLOW_MS, SLOW_MS])
  const moved = [{ ...at, item: item({ review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', checks: { ok: 2, failed: 0, pending: 0, total: 2 } }) }]
  assert.equal(nextSched(s, moved, false, 8, NOBODY).delay, FAST_MS)
  const settled = [{ ...at, item: item({ review: 'APPROVED', mergeState: 'CLEAN', checks: { ok: 2, failed: 0, pending: 0, total: 2 } }) }]
  assert.equal(nextSched(s, settled, false, 8, NOBODY).delay, SLOW_MS)
  const errs: number[] = []
  let e: Sched | undefined = nextSched(undefined, waiting, false, 0, NOBODY)
  for (let i = 0; i < 7; i++) errs.push((e = nextSched(e, waiting, true, i, NOBODY)).delay)
  assert.deepEqual(errs, [ERROR_TTL_MS, 2 * ERROR_TTL_MS, 4 * ERROR_TTL_MS, 8 * ERROR_TTL_MS, 16 * ERROR_TTL_MS, SLOW_MS, SLOW_MS])
  assert.equal(nextSched(e, waiting, false, 9, NOBODY).delay, FAST_MS)
})

// The viewer's PRs #1319 and #2 tracked in the band, with plenty of quota left.
const TRACKED: Tracked[] = [{ repo: 'acme/pos-api', number: 1319 }, { repo: 'acme/pos-api', number: 2 }]
const ME: Mine = mineOf('me', TRACKED, { remaining: 4000, resetAt: 3_600_000 }, 0)

test('your own tracked PR that cannot merge yet is asked every 5 s with no backoff; a ready or yellow one leaves the tier', () => {
  const at = { at: 0, loading: false }
  const own = (over: Partial<Item>) => [{ ...at, item: item({ author: 'me', review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', ...over }) }]
  let s: Sched | undefined
  // 30 minutes of unchanged answers.
  for (let i = 0; i < 360; i++) assert.equal((s = nextSched(s, own({}), false, i * MINE_MS, ME)).delay, MINE_MS)
  for (const m of ['DIRTY', 'BLOCKED', 'UNKNOWN', 'BEHIND']) assert.equal(entryDelay(own({ mergeState: m })[0], ME), MINE_MS)
  // UNSTABLE draws a yellow ⇡: it can merge, so it goes back to the busy tier.
  assert.equal(entryDelay(own({ mergeState: 'UNSTABLE' })[0], ME), FAST_MS)
  // Unknown viewer, a draft, a ready or a merged PR: the old tiers.
  assert.equal(nextSched(undefined, own({}), false, 0, NOBODY).delay, FAST_MS)
  assert.equal(entryDelay(own({ state: 'DRAFT' })[0], ME), FAST_MS)
  assert.equal(nextSched(s, own({ review: 'APPROVED', mergeState: 'CLEAN' }), false, 0, ME).delay, SLOW_MS)
  assert.equal(entryDelay(own({ state: 'MERGED' })[0], ME), Infinity)
  // The repo goes on its turn only; a settled neighbour waits for its own 5 minutes.
  const entries: [number, Entry][] = [[1319, own({})[0]!], [2, { ...at, item: item({ number: 2 }) }]]
  const sched: Sched = { at: 0, delay: MINE_MS, print: '', errors: 0 }
  assert.deepEqual(toAsk(entries, 1319, false, sched, MINE_MS - 1, ME), [])
  assert.deepEqual(toAsk(entries, 1319, false, sched, MINE_MS, ME), [1319])
})

test('someone else\'s PR backs off when it is alone in its repo', () => {
  const theirs: number[] = []
  let t: Sched | undefined
  const other = [{ at: 0, loading: false, item: item({ author: 'other', review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED' }) }]
  for (let i = 0; i < 7; i++) theirs.push((t = nextSched(t, other, false, i, ME)).delay)
  assert.deepEqual(theirs, [FAST_MS, 2 * FAST_MS, 4 * FAST_MS, 8 * FAST_MS, 16 * FAST_MS, SLOW_MS, SLOW_MS])
})

test('a repo with your 5 s PR next to someone else\'s goes every 5 s, but asks theirs only when its own delay has passed', () => {
  const at = { at: 0, loading: false }
  const mine = { ...at, item: item({ author: 'me', review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED' }) }
  const theirs = { ...at, item: item({ number: 2, author: 'other', review: 'APPROVED', mergeState: 'CLEAN', checks: { ok: 1, failed: 0, pending: 0, total: 1 } }) }
  const entries: [number, Entry][] = [[1319, mine], [2, theirs]]
  const s = nextSched(undefined, [mine, theirs], false, 0, ME)
  assert.equal(s.delay, MINE_MS)
  assert.deepEqual(toAsk(entries, 2, false, s, MINE_MS, ME), [1319])
  assert.deepEqual(toAsk(entries, 2, false, s, SLOW_MS, ME), [1319, 2])
  const lookup = (t: Tracked) => entries.find(([n]) => n === t.number)?.[1]
  assert.deepEqual(duePolls(TRACKED, lookup, new Map([['acme/pos-api', s]]), MINE_MS, ME), [{ repo: 'acme/pos-api', numbers: [1319] }])
})

test('only tracked references get 5 s: your PR that only shows in a reply keeps the old tiers', () => {
  const own = { at: 0, loading: false, item: item({ number: 77, author: 'me', review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', checks: { ok: 1, failed: 0, pending: 0, total: 1 } }) }
  assert.equal(entryDelay(own, ME), FAST_MS)
  assert.equal(entryDelay(own, mineOf('me', [{ repo: 'ACME/pos-api', number: 77 }], undefined, 0)), MINE_MS)
})

test('a GitHub quota below 1000 points drops the 5 s tier to 10 s with its backoff, until it recovers or resets', () => {
  const own = [{ at: 0, loading: false, item: item({ author: 'me', review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', checks: { ok: 1, failed: 0, pending: 0, total: 1 } }) }]
  const low: Quota = { remaining: QUOTA_FLOOR - 1, resetAt: 3_600_000 }
  assert.equal(quotaLow(low, 0), true)
  assert.equal(quotaLow({ ...low, remaining: QUOTA_FLOOR }, 0), false)
  assert.equal(quotaLow(low, 3_600_000), false)
  assert.equal(quotaLow(undefined, 0), false)
  const delays: number[] = []
  let s: Sched | undefined
  for (let i = 0; i < 3; i++) delays.push((s = nextSched(s, own, false, i, mineOf('me', TRACKED, low, i))).delay)
  assert.deepEqual(delays, [FAST_MS, 2 * FAST_MS, 4 * FAST_MS])
  assert.equal(nextSched(s, own, false, 3, mineOf('me', TRACKED, { ...low, remaining: 4000 }, 3)).delay, MINE_MS)
  assert.equal(nextSched(s, own, false, 3_600_000, mineOf('me', TRACKED, low, 3_600_000)).delay, MINE_MS)
})

test('readAnswer reads the quota GitHub sends with each query', () => {
  const stdout = JSON.stringify({ data: { viewer: { login: 'me' }, rateLimit: { remaining: 812, resetAt: '2026-01-01T01:00:00Z' }, repository: { n1: null } } })
  assert.deepEqual(readAnswer('acme/pos-api', [1], { stdout, stderr: '', code: 0 }).quota, { remaining: 812, resetAt: Date.parse('2026-01-01T01:00:00Z') })
  assert.ok(query('acme/pos-api', [1]).includes('rateLimit { remaining resetAt }'))
})

test('c copies the title and number, then the link; the rich text links the title, then names the repo', () => {
  const pr = item({ repo: 'accodev/pullywog', number: 58, title: 'feat!: one /pullywog command with help, track & <untrack>', url: 'https://github.com/accodev/pullywog/pull/58' })
  const { name, html, text } = linkFormats(pr)
  assert.equal(name, 'accodev/pullywog#58')
  assert.equal(text, 'feat!: one /pullywog command with help, track & <untrack> (#58)\nhttps://github.com/accodev/pullywog/pull/58')
  assert.ok(html.includes('<!--StartFragment--><a href="https://github.com/accodev/pullywog/pull/58">feat!: one /pullywog command with help, track &amp; &lt;untrack&gt;</a> accodev/pullywog#58<!--EndFragment-->'))
})

test('a push, a review or a comment that changes no count still counts as a change', () => {
  const waiting = (updated: string) => [{ at: 0, loading: false, item: item({ review: 'REVIEW_REQUIRED', mergeState: 'BLOCKED', updated }) }]
  const s = nextSched(nextSched(undefined, waiting('2026-01-01T00:00:00Z'), false, 0, NOBODY), waiting('2026-01-01T00:00:00Z'), false, 1, NOBODY)
  assert.equal(s.delay, 2 * FAST_MS)
  assert.equal(nextSched(s, waiting('2026-01-01T00:05:00Z'), false, 2, NOBODY).delay, FAST_MS)
})

test('a repo\'s turn asks the busy numbers and only the settled ones whose own 5 min have passed', () => {
  const entries = new Map<string, Entry>([
    ['acme/pos-api#1', { at: 0, loading: false, item: item({ number: 1, mergeState: 'UNKNOWN' }) }],
    ['acme/pos-api#2', { at: 0, loading: false, item: item({ number: 2, state: 'MERGED' }) }],
    ['acme/pos-api#3', { at: 0, loading: false, item: item({ number: 3, review: 'APPROVED', mergeState: 'CLEAN', checks: undefined }) }],
  ])
  const all = repoEntries(entries, 'acme/pos-api')
  const s: Sched = { at: 0, delay: FAST_MS, print: '', errors: 0 }
  assert.deepEqual(toAsk(all, 1, false, s, FAST_MS - 1, NOBODY), [])
  assert.deepEqual(toAsk(all, 1, false, s, FAST_MS, NOBODY), [1])
  // A render that asks for the settled number does not send it before its own 5 min; a merged one never goes.
  assert.deepEqual(toAsk(all, 3, false, s, FAST_MS, NOBODY), [1])
  assert.deepEqual(toAsk(all, 2, false, s, SLOW_MS, NOBODY), [])
  assert.deepEqual(toAsk(all, 1, false, s, SLOW_MS, NOBODY), [1, 3])
  assert.deepEqual(toAsk(all, 2, true, s, 0, NOBODY), [2])
  const tracked = [1, 2, 3].map((number) => ({ repo: 'acme/pos-api', number }))
  const sched = new Map([['acme/pos-api', s]])
  assert.deepEqual(duePolls(tracked, (t) => entries.get(keyFor(t.repo, t.number)), sched, FAST_MS, NOBODY), [{ repo: 'acme/pos-api', numbers: [1] }])
  assert.deepEqual(duePolls(tracked, (t) => entries.get(keyFor(t.repo, t.number)), sched, SLOW_MS, NOBODY), [{ repo: 'acme/pos-api', numbers: [1, 3] }])
})

test('a reference first seen during a rate limit is asked after the reset, also in a repo that never polls', async () => {
  let clock = 1_700_000_000_000
  const cache = new Map<string, Entry>()
  const sched = new Map<string, Sched>()
  // #1307 is merged: its repo's schedule never comes round again.
  cache.set(keyFor('acme/pos-api', 1307), { at: clock, loading: false, item: item({ number: 1307, state: 'MERGED' }) })
  sched.set('acme/pos-api', nextSched(undefined, repoEntries(cache, 'acme/pos-api').map(([, e]) => e), false, clock, NOBODY))
  assert.equal(sched.get('acme/pos-api')!.delay, Infinity)
  // Another repo runs into the rate limit, reset 120 s ahead.
  const limited = { status: 200, ok: true, text: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', headers: { 'x-ratelimit-reset': String(clock / 1000 + 120) } }
  const gql = githubClient(async () => ({ code: 0, stdout: 'tok\n', stderr: '' }), async () => limited, () => clock)
  await gql('other/lib')
  // #1320 is mentioned while parked: want leaves a placeholder and sends nothing.
  const parked = gql.parkedUntil()
  assert.ok(parked)
  cache.set(keyFor('acme/pos-api', 1320), { at: clock, loading: false, error: rateMessage(parked) })
  clock += 120_000
  assert.equal(gql.parkedUntil(), 0)
  assert.deepEqual(toAsk(repoEntries(cache, 'acme/pos-api'), 1320, false, sched.get('acme/pos-api'), clock, NOBODY), [1320])
  assert.deepEqual(toAsk(repoEntries(cache, 'acme/pos-api'), 1307, false, sched.get('acme/pos-api'), clock, NOBODY), [])
})

test('a number that never got an answer and keeps failing backs off with its repo', () => {
  const failing: [number, Entry][] = [[5, { at: 0, loading: false, error: 'timeout' }]]
  const s: Sched = { at: 0, delay: 160_000, print: '', errors: 5 }
  assert.deepEqual(toAsk(failing, 5, false, s, 10_000, NOBODY), [])
  assert.deepEqual(toAsk(failing, 5, false, s, 160_000, NOBODY), [5])
  assert.deepEqual(duePolls([{ repo: 'acme/pos-api', number: 5 }], () => failing[0]![1], new Map([['acme/pos-api', s]]), 10_000, NOBODY), [])
  // gh cannot read GitHub yet: no failure, so the gray ? is checked again after 5 min, not every 10 s.
  const unread: [number, Entry][] = [[5, { at: 0, loading: false, error: 'gh: not logged in' }]]
  const fine: Sched = { at: 0, delay: SLOW_MS, print: '', errors: 0 }
  assert.deepEqual(toAsk(unread, 5, false, fine, ERROR_TTL_MS, NOBODY), [5])
})

test('the timer polls a tracked placeholder in a repo whose schedule never comes round', () => {
  const cache = new Map<string, Entry>([
    [keyFor('acme/pos-api', 1307), { at: 0, loading: false, item: item({ number: 1307, state: 'MERGED' }) }],
    [keyFor('acme/pos-api', 1320), { at: 0, loading: false, error: rateMessage(120_000) }],
  ])
  const sched = new Map<string, Sched>([['acme/pos-api', { at: 0, delay: Infinity, print: '', errors: 0 }]])
  const tracked = [1307, 1320].map((number) => ({ repo: 'acme/pos-api', number }))
  const lookup = (t: Tracked) => cache.get(keyFor(t.repo, t.number))
  assert.deepEqual(duePolls(tracked, lookup, sched, 5_000, NOBODY), [])
  assert.deepEqual(duePolls(tracked, lookup, sched, 130_000, NOBODY), [{ repo: 'acme/pos-api', numbers: [1320] }])
  assert.deepEqual(toAsk(repoEntries(cache, 'acme/pos-api'), 1320, false, sched.get('acme/pos-api'), 130_000, NOBODY), [1320])
})

test('duePolls asks the tracked repos whose turn has come, never a merged PR', () => {
  const entries = new Map<string, Entry>([
    ['busy#1', { at: 0, loading: false, item: item({ number: 1, mergeState: 'UNKNOWN' }) }],
    ['busy#2', { at: 0, loading: false, item: item({ number: 2, state: 'MERGED' }) }],
    ['calm#3', { at: 0, loading: false, item: item({ number: 3, checks: undefined, review: 'APPROVED', mergeState: 'CLEAN' }) }],
    ['gone#4', { at: 0, loading: false, item: item({ number: 4, state: 'MERGED' }) }],
  ])
  const refs = [{ repo: 'busy', number: 1 }, { repo: 'busy', number: 2 }, { repo: 'calm', number: 3 }, { repo: 'gone', number: 4 }]
  const lookup = (t: Tracked) => entries.get(`${t.repo}#${t.number}`)
  const sched = new Map<string, Sched>([['busy', { at: 0, delay: FAST_MS, print: '', errors: 0 }], ['calm', { at: 0, delay: SLOW_MS, print: '', errors: 0 }]])
  assert.deepEqual(duePolls(refs, lookup, sched, 5_000, NOBODY), [])
  assert.deepEqual(duePolls(refs, lookup, sched, FAST_MS, NOBODY), [{ repo: 'busy', numbers: [1] }])
  assert.deepEqual(duePolls(refs, lookup, sched, SLOW_MS, NOBODY).map((d) => d.repo), ['busy', 'calm'])
  assert.deepEqual(repoEntries(entries, 'BUSY').map(([n]) => n), [1, 2])
})

test('reads GitHub\'s rate limits: RATE_LIMITED, 403 and 429, retry-after and x-ratelimit-reset', () => {
  const now = 1_700_000_000_000
  assert.equal(rateLimit(200, {}, '{"data":{}}', '', now), undefined)
  assert.equal(rateLimit(403, {}, '{"message":"Resource not accessible"}', 'HTTP 403', now), undefined)
  const reset = String(now / 1000 + 600)
  assert.deepEqual(rateLimit(200, { 'x-ratelimit-reset': reset }, '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', '', now), { blocked: true, until: now + 600_000 })
  assert.deepEqual(rateLimit(403, { 'retry-after': '30' }, '{}', '', now), { blocked: true, until: now + 30_000 })
  assert.deepEqual(rateLimit(429, {}, '', '', now), { blocked: true, until: undefined })
  assert.deepEqual(rateLimit(403, {}, '{"message":"You have exceeded a secondary rate limit"}', '', now), { blocked: true, until: undefined })
  // The last request of the hour still answers: its data counts, and the next waits.
  assert.deepEqual(rateLimit(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, '{"data":{}}', '', now), { blocked: false, until: now + 600_000 })
  // gh: its stderr names the limit.
  assert.deepEqual(rateLimit(0, {}, '', 'gh: API rate limit exceeded for user', now), { blocked: true, until: undefined })
  // A reset days ahead (a wrong clock, a bad header) parks for an hour at most.
  assert.deepEqual(rateLimit(200, { 'x-ratelimit-reset': String(now / 1000 + 2 * 86_400) }, '{"errors":[{"type":"RATE_LIMITED"}]}', '', now), { blocked: true, until: now + MAX_PARK_MS })
  assert.deepEqual(rateLimit(403, { 'retry-after': '7200' }, '{}', '', now), { blocked: true, until: now + MAX_PARK_MS })
})

test('githubClient reads github.com\'s token once, sends it only to GitHub, re-reads it on 401, and falls back to gh', async () => {
  const runs: string[][] = []
  let tokens = ['t-one', 't-two']
  const ghBody = '{"data":{"viewer":{"login":"from-gh"}}}'
  const run: Runner = async (argv) => {
    runs.push(argv)
    if (argv[1] === 'auth') return { code: tokens.length ? 0 : 1, stdout: tokens.length ? `${tokens.shift()}\n` : '', stderr: '' }
    return { code: 0, stdout: ghBody, stderr: '' }
  }
  const sent: { url: string; auth?: string }[] = []
  let status = 200
  const fetcher: Fetcher = async (url, init) => {
    sent.push({ url, auth: init.headers.Authorization })
    assert.equal(init.headers['User-Agent'], 'pullywog')
    assert.deepEqual(JSON.parse(init.body), { query: 'q' })
    return status === 200 ? { status, ok: true, text: '{"data":{}}', headers: {} } : { status, ok: false, text: '{"message":"Bad credentials"}', headers: {} }
  }
  let clock = 0
  const gql = githubClient(run, fetcher, () => clock)
  assert.deepEqual(await gql('q'), { stdout: '{"data":{}}', stderr: '', code: 0 })
  await gql('q')
  assert.deepEqual(runs.filter((r) => r[1] === 'auth'), [['gh', 'auth', 'token', '--hostname', 'github.com']])
  assert.deepEqual(sent.map((s) => [s.url, s.auth]), [[GRAPHQL_URL, 'bearer t-one'], [GRAPHQL_URL, 'bearer t-one']])
  // 401: read once more, retry once with the new token; a second 401 goes through gh.
  status = 401
  const out = await gql('q')
  assert.deepEqual(sent.slice(2).map((s) => s.auth), ['bearer t-one', 'bearer t-two'])
  assert.equal(out.stdout, ghBody)
  assert.equal(runs.at(-1)![1], 'api')
  // Refused twice: gh answers for 5 minutes without trying HTTP.
  const sentBefore = sent.length
  await gql('q')
  assert.equal(sent.length, sentBefore)
  clock = TOKEN_RETRY_MS
  tokens = ['t-two']
  status = 200
  await gql('q')
  assert.equal(sent.length, sentBefore + 1)
  // The token never reaches what a failure shows.
  tokens = ['t-three']
  const bad = await githubClient(run, async () => ({ status: 502, ok: false, text: '<html>', headers: {} }))('q')
  assert.equal(bad.stderr, 'HTTP 502')
  assert.ok(!JSON.stringify(bad).includes('t-'))
  assert.deepEqual(readGh(bad.stdout, bad.stderr, bad.code), { error: 'GitHub sent no data (HTTP 502)' })
})

test('githubClient: repos refused at once share one re-read; the same token again turns HTTP off for 5 min', async () => {
  const runs: string[] = []
  const run: Runner = async (argv) => {
    runs.push(argv[1]!)
    return argv[1] === 'auth' ? { code: 0, stdout: 'same\n', stderr: '' } : { code: 0, stdout: '{"data":{}}', stderr: '' }
  }
  let fetched = 0
  const gql = githubClient(run, async () => (fetched++, { status: 401, ok: false, text: '{"message":"Bad credentials"}', headers: {} }), () => 0)
  await Promise.all([gql('a'), gql('b'), gql('c')])
  assert.equal(runs.filter((r) => r === 'auth').length, 2)
  assert.equal(fetched, 3)
  await gql('d')
  assert.equal(fetched, 3)
})

test('githubClient uses gh when there is no fetch, no token, fetch throws, or GitHub redirects', async () => {
  const calls: string[] = []
  const run = (token: boolean): Runner => async (argv) => {
    calls.push(argv[1]!)
    return argv[1] === 'auth' ? { code: token ? 0 : 1, stdout: token ? 'tok\n' : '', stderr: '' } : { code: 0, stdout: '{"data":{}}', stderr: '' }
  }
  await githubClient(run(true), undefined)('q')
  assert.deepEqual(calls.splice(0), ['api'])
  let fetched = 0
  let clock = 0
  const noToken = githubClient(run(false), async () => (fetched++, { status: 200, ok: true, text: '{"data":{}}', headers: {} }), () => clock)
  await noToken('q')
  await noToken('q')
  assert.deepEqual(calls.splice(0), ['auth', 'api', 'api'])
  // No token: gh is asked again after 5 minutes, not never.
  clock = TOKEN_RETRY_MS
  await noToken('q')
  assert.deepEqual(calls.splice(0), ['auth', 'api'])
  assert.equal(fetched, 0)
  await githubClient(run(true), async () => { throw new Error('offline') })('q')
  assert.deepEqual(calls.splice(0), ['auth', 'api'])
  const moved = await githubClient(run(true), async () => ({ status: 302, ok: false, text: '', headers: { location: 'https://elsewhere.example' } }))('q')
  assert.deepEqual(calls.splice(0), ['auth', 'api'])
  assert.equal(moved.stdout, '{"data":{}}')
  // An empty 200 names the status, not gh.
  const empty = await githubClient(run(true), async () => ({ status: 200, ok: true, text: '', headers: {} }))('q')
  assert.deepEqual(readAnswer('o/r', [1], empty).got, [{ number: 1, error: 'GitHub sent no data (HTTP 200)' }])
})

test('githubClient parks every request on a rate limit until GitHub says, 60 s when it does not', async () => {
  let clock = 1_700_000_000_000
  const calls: string[] = []
  const run: Runner = async (argv) => (calls.push(argv[1]!), argv[1] === 'auth' ? { code: 0, stdout: 'tok\n', stderr: '' } : { code: 1, stdout: '', stderr: 'gh: API rate limit exceeded' })
  let answer = { status: 200, ok: true, text: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', headers: { 'x-ratelimit-reset': String(clock / 1000 + 120) } as Record<string, string> }
  let fetched = 0
  const gql = githubClient(run, async () => (fetched++, answer), () => clock)
  const first = await gql('q')
  assert.equal(first.code, 1)
  assert.equal(first.limited, clock + 120_000)
  assert.equal(first.stderr, rateMessage(clock + 120_000))
  assert.match(first.stderr, /^GitHub rate limit: retrying at \d\d:\d\d$/)
  assert.deepEqual(readAnswer('o/r', [1, 2], first).got.map((g) => g.error), [first.stderr, first.stderr])
  assert.equal(gql.parkedUntil(), clock + 120_000)
  // Parked: no request at all, through HTTP or gh.
  const callsBefore = calls.length
  assert.equal((await gql('q')).limited, clock + 120_000)
  assert.equal(fetched, 1)
  assert.equal(calls.length, callsBefore)
  clock += 120_000
  assert.equal(gql.parkedUntil(), 0)
  answer = { status: 429, ok: false, text: '', headers: {} }
  assert.equal((await gql('q')).limited, clock + LIMIT_MS)
  clock += LIMIT_MS
  assert.equal((await gql('q')).limited, clock + 2 * LIMIT_MS)
})

test('a null alias is missing only on a NOT_FOUND for that alias; any other null retries', () => {
  const out = (body: unknown) => ({ stdout: JSON.stringify(body), stderr: '', code: 0 })
  const body = {
    data: { viewer: { login: 'me' }, repository: { n1: null, n2: null } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'n1'], message: 'Could not resolve to an issue or pull request with the number of 1.' }, { message: 'timeout', path: ['repository', 'n2', 'statusCheckRollup'] }],
  }
  assert.deepEqual(readAnswer('o/r', [1, 2], out(body)), { viewer: 'me', got: [{ number: 1, missing: true }, { number: 2, error: 'timeout' }] })
  assert.deepEqual(readAnswer('o/r', [3], out({ data: { repository: { n3: null } } })).got, [{ number: 3, error: 'GitHub sent no data for #3' }])
})

test('draws a gray dot for a stale answer and a gray x for none when GitHub does not answer', () => {
  const open = item({ number: 7, state: 'OPEN' })
  const at = Date.now()
  assert.ok(decorate('a/b#7', () => ({ item: open, at, loading: false })).includes(paint('open', DOT)))
  assert.ok(decorate('a/b#7', () => ({ item: open, error: 'GitHub sent no data (gh: HTTP 502)', at, loading: false })).includes(paint('dim', DOT)))
  assert.ok(decorate('a/b#7', () => ({ error: 'GitHub sent no data (gh: HTTP 502)', at, loading: false })).includes(paint('dim', 'x')))
})

test('classifyAccess reads gh missing, signed out and an unreadable repo from what gh and GitHub say', () => {
  // Pi's run when the spawn fails; a shell; Windows.
  assert.equal(classifyAccess({ code: -1, stdout: '', stderr: 'Error: spawn gh ENOENT' }), 'no-gh')
  assert.equal(classifyAccess({ code: 127, stdout: '', stderr: 'sh: gh: command not found' }), 'no-gh')
  // `gh auth token` and `gh api` with no account, as gh 2.x answers.
  assert.equal(classifyAccess({ code: 1, stdout: '', stderr: 'no oauth token found for github.com\n' }), 'signed-out')
  assert.equal(classifyAccess({ code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n' }), 'signed-out')
  // GitHub's answer for a repo the account cannot see, as gh prints it (exit 1).
  const notFound = '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"],"locations":[{"line":1,"column":3}],"message":"Could not resolve to a Repository with the name \'acme/secret\'."}]}'
  assert.equal(classifyAccess({ code: 1, stdout: notFound, stderr: "gh: Could not resolve to a Repository with the name 'acme/secret'." }), 'no-repo')
  assert.equal(classifyAccess({ code: 0, stdout: notFound, stderr: '' }), 'no-repo')
  const saml = '{"data":{"repository":null},"errors":[{"type":"FORBIDDEN","path":["repository"],"message":"Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization."}]}'
  assert.equal(classifyAccess({ code: 1, stdout: saml, stderr: '' }), 'no-repo')
  // A number the repo does not have is only missing; a 502 is a failure to retry; a good answer is fine.
  assert.equal(classifyAccess({ code: 1, stdout: '{"data":{"repository":{"n9":null}},"errors":[{"type":"NOT_FOUND","path":["repository","n9"],"message":"x"}]}', stderr: '' }), undefined)
  assert.equal(classifyAccess({ code: 1, stdout: '<html>', stderr: 'HTTP 502' }), undefined)
  assert.equal(classifyAccess({ code: 0, stdout: '{"data":{"repository":{}}}', stderr: '' }), undefined)
})

test('the setup card says what to do, the same words in both agents', () => {
  const text = (a: Access) => accessLines(a, 'acme/secret').map((row) => row.map((r) => r.text).join(''))
  assert.deepEqual(text('no-gh'), ["pullywog can't read GitHub yet.", '1. Install gh: https://cli.github.com', '2. Run: gh auth login', 'Picked up within 5 minutes, no restart.'])
  assert.deepEqual(text('signed-out'), ["pullywog can't read GitHub yet.", 'Run: gh auth login', 'Picked up within 5 minutes, no restart.'])
  assert.deepEqual(text('no-repo'), ['gh cannot read acme/secret.', 'Check that your account can see it, or run', 'gh auth refresh if the org needs SSO.'])
  const runs = accessLines('no-gh', 'x').flat()
  assert.deepEqual(runs.find((r) => r.tone === 'link'), { text: 'https://cli.github.com', tone: 'link', href: 'https://cli.github.com' })
  assert.equal(accessLines('signed-out', 'x').flat().find((r) => r.tone === 'accent')?.text, 'gh auth login')
  assert.equal(accessLines('no-repo', 'x').flat().find((r) => r.tone === 'accent')?.text, 'gh auth refresh')
  const card = accessCard('no-gh', 'x').map(plain).join('\n')
  assert.match(card, /2\. Run: gh auth login/)
  assert.match(accessCard('no-gh', 'x').join(''), /\x1b\]8;;https:\/\/cli\.github\.com/)
  assert.match(accessCard('no-gh', 'x').join(''), /\x1b\[94mgh \x1b\[39m\x1b\[94mauth /)
})

test('a gray ? marks a reference or chip GitHub cannot be read for, re-checked every 5 minutes', () => {
  const denied: Entry = { at: 0, loading: false, access: 'no-gh' }
  assert.equal(decorate('See a/b#7.', () => denied), `See ${paint('dim', '?')} ${paint('link', 'a/b#7')}.`)
  // The pointer finds it by its mark, so the setup card opens on hover.
  assert.deepEqual(refAt('See ? a/b#7.', 6), { repo: 'a/b', number: 7 })
  const kept: Entry = { at: 0, loading: false, access: 'no-repo', item: item({ number: 7 }) }
  assert.match(plain(chip({ repo: 'a/b', number: 7 }, kept, false, style).text), /^ \? #7 Fix/)
  assert.equal(plain(chip({ repo: 'a/b', number: 7 }, denied, false, style).text), ' ? #7')
  assert.equal(entryDelay({ ...kept, item: item({ mergeState: 'UNKNOWN' }) }, NOBODY), SLOW_MS)
  // State 3 slows only its repo: another repo with a busy PR keeps its 10 s.
  const entries = new Map<string, Entry>([
    ['secret#1', { at: 0, loading: false, access: 'no-repo' }],
    ['ok#2', { at: 0, loading: false, item: item({ number: 2, mergeState: 'UNKNOWN' }) }],
  ])
  // After an answer each repo waits as long as its entries say: the unreadable one 5 minutes.
  const sched = new Map<string, Sched>([['secret', nextSched(undefined, [entries.get('secret#1')], false, 0, NOBODY)], ['ok', nextSched(undefined, [entries.get('ok#2')], false, 0, NOBODY)]])
  const refs = [{ repo: 'secret', number: 1 }, { repo: 'ok', number: 2 }]
  const due = (now: number) => duePolls(refs, (t) => entries.get(`${t.repo}#${t.number}`), sched, now, NOBODY).map((d) => d.repo).sort()
  assert.deepEqual(due(FAST_MS), ['ok'])
  assert.deepEqual(due(SLOW_MS - 1), ['ok'])
  assert.deepEqual(due(SLOW_MS), ['ok', 'secret'])
  // A good answer replaces the entry, so the ? goes with it.
  entries.set('secret#1', { at: SLOW_MS, loading: false, item: item({ number: 1 }) })
  assert.match(plain(chip({ repo: 'secret', number: 1 }, entries.get('secret#1'), false, style).text), /^ ⬤ #1/)
})

test('signing in later clears the signed-out state without a restart', async () => {
  let signedIn = false
  let clock = 0
  const run: Runner = async (argv) => {
    if (argv[1] === 'auth') return signedIn ? { code: 0, stdout: 'tok\n', stderr: '' } : { code: 1, stdout: '', stderr: 'no oauth token found for github.com\n' }
    return signedIn ? { code: 0, stdout: '{"data":{"repository":{}}}', stderr: '' } : { code: 4, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' }
  }
  let fetched = 0
  const gql = githubClient(run, async () => (fetched++, { status: 200, ok: true, text: '{"data":{"repository":{}}}', headers: {} }), () => clock)
  assert.equal(classifyAccess(await gql('q')), 'signed-out')
  signedIn = true
  // The next poll already goes through: gh answers while the token waits for its re-read.
  clock = 60_000
  assert.equal(classifyAccess(await gql('q')), undefined)
  assert.equal(fetched, 0)
  // Five minutes after the failed read, the token is read again and the direct path takes over.
  clock = TOKEN_RETRY_MS
  assert.equal(classifyAccess(await gql('q')), undefined)
  assert.equal(fetched, 1)
})

test('/pullywog track and untrack read #N, a bare N, owner/repo#N and a GitHub URL, and nothing else', () => {
  assert.deepEqual(parseRef(' #1234 '), { repo: null, number: 1234 })
  assert.deepEqual(parseRef('1234'), { repo: null, number: 1234 })
  assert.deepEqual(parseRef('acme/shop#58'), { repo: 'acme/shop', number: 58 })
  assert.deepEqual(parseRef('https://github.com/acme/pos-api/pull/1319'), { repo: 'acme/pos-api', number: 1319 })
  assert.equal(parseRef('soon'), null)
  assert.equal(parseRef(''), null)
  assert.equal(parseRef('#0'), null)
  assert.equal(parseRef('0'), null)
  assert.equal(parseRef('acme/shop#0'), null)
})

test('the github line says each state: not checked, no gh, signed out, rate limited, signed in', () => {
  const at = new Date(2026, 0, 2, 14, 5).getTime()
  assert.equal(githubLine({ signedIn: false, repos: 0 }), 'not checked yet')
  assert.equal(githubLine({ access: 'no-gh', signedIn: false, repos: 0 }), 'gh not installed: https://cli.github.com, then gh auth login')
  assert.equal(githubLine({ access: 'signed-out', signedIn: true, repos: 2 }), 'signed out: run gh auth login')
  assert.equal(githubLine({ limitedUntil: at, signedIn: true, repos: 2 }), 'rate limited: retrying at 14:05')
  assert.equal(githubLine({ signedIn: true, repos: 3, nextMs: 7_200 }), 'signed in · 3 repos · next check in 8 s')
  assert.equal(githubLine({ signedIn: true, repos: 1 }), 'signed in · 1 repo')
  // An overdue check promises no time: it waits for a draw or the band's timer.
  assert.equal(githubLine({ signedIn: true, repos: 2, nextMs: 0 }), 'signed in · 2 repos')
  // Checks that fail for another reason than access say so, cut to the help's width.
  assert.equal(githubLine({ signedIn: false, failing: 'HTTP 502', repos: 1 }), 'no answer from GitHub yet: HTTP 502')
  const long = githubLine({ signedIn: false, failing: `GitHub sent no data (${'x'.repeat(100)})\nmore`, repos: 1 })
  assert.equal(long.length, HELP_WIDTH - 12)
  assert.ok(long.endsWith('…'))
})

test('the next check is the soonest of the counted repos, never a merged one\'s Infinity', () => {
  const sched = new Map<string, Sched>([
    ['acme/shop', { at: 1_000, delay: FAST_MS, print: '', errors: 0 }],
    ['acme/pos-api', { at: 0, delay: SLOW_MS, print: '', errors: 0 }],
    ['other/lib', { at: 0, delay: Infinity, print: '', errors: 0 }],
  ])
  assert.equal(nextCheck(sched, ['acme/shop', 'Acme/Pos-Api'], 3_000), 8_000)
  assert.equal(nextCheck(sched, ['other/lib'], 3_000), undefined)
  assert.equal(nextCheck(sched, ['acme/shop'], 60_000), 0)
})

test('/pullywog: each host\'s keys, colored marks, and every line within 80 columns in every state', () => {
  const states = [
    { signedIn: false, repos: 0 },
    { access: 'no-gh' as const, signedIn: false, repos: 0 },
    { access: 'signed-out' as const, signedIn: false, repos: 0 },
    { limitedUntil: Date.now() + 60_000, signedIn: true, repos: 1 },
    { signedIn: true, repos: 12, nextMs: 299_000 },
    { signedIn: false, failing: 'x'.repeat(200), repos: 3 },
  ]
  for (const host of ['claude', 'pi'] as const) {
    for (const g of states) {
      const lines = helpLines(host, '1.5.0', g)
      for (const line of lines) assert.ok([...plain(line)].length <= 75, `${host}: ${plain(line)}`)
      assert.equal(plain(lines.at(-1)!), `github      ${githubLine(g)}`)
      assert.equal(lines[0], 'pullywog 1.5.0 · GitHub PRs in the transcript')
      // Claude Code prints `pullywog: ` before a plugin command's output.
      assert.equal(helpLines(host, '1.5.0', g, true, false)[0], '1.5.0 · GitHub PRs in the transcript')
      assert.equal(helpLines(host, undefined, g, true, false)[0], 'GitHub PRs in the transcript')
    }
  }
  const pi = helpLines('pi', undefined, { signedIn: false, repos: 0 })
  assert.equal(pi[0], 'pullywog · GitHub PRs in the transcript')
  assert.ok(pi.includes('band        alt+a: focus · ↑ ↓ pick · esc back'))
  assert.ok(pi.includes('fold        click [-] or [+] at the end of the top line'))
  assert.ok(pi.includes('track       click a reference, or /pullywog track #1234 · untrack #1234'))
  assert.ok(pi.includes("            /pullywog track alone: pick one of this session's references"))
  const claude = helpLines('claude', undefined, { signedIn: false, repos: 0 }).map(plain)
  assert.ok(claude.includes('band        ctrl+x tab: focus · ↑ ↓ pick · esc back'))
  assert.ok(claude.includes('fold        [-] above the band, or ctrl+x ctrl+a'))
  // The dots in the states' colors, as the transcript's.
  const marks = pi.find((l) => l.startsWith('marks'))!
  assert.ok(marks.includes(`${paint('open', DOT)} open · ${paint('draft', DOT)} draft · ${paint('merged', DOT)} merged · ${paint('closed', DOT)} closed`))
  // The failed mark as the transcript draws it, and the band's beside it.
  assert.ok(claude.includes('            x failed (× in the band) · ? gh not set up'))
  assert.deepEqual(helpLines('pi', undefined, { signedIn: false, repos: 0 }, false), pi.map(plain))
})

test('the note to the model asks for references that name their repo, and names the folder\'s repo when known', () => {
  assert.match(modelNote(null), /markdown link .*owner\/repo#1234.*a bare #1234 stays plain text\.$/)
  assert.ok(!modelNote(undefined).includes("This folder's"))
  assert.ok(modelNote('acme/shop').endsWith("This folder's GitHub repo is acme/shop."))
})

test('/pullywog track still takes a bare number for the folder\'s repo', () => {
  assert.deepEqual(parseRef('#1234'), { repo: null, number: 1234 })
  assert.deepEqual(parseRef('1234'), { repo: null, number: 1234 })
  assert.deepEqual(parseRef('acme/shop#58'), { repo: 'acme/shop', number: 58 })
})

test('before_agent_start adds the note as its own section and keeps the others', async () => {
  const e = { systemPromptOptions: { sections: { other: 'kept' } as Record<string, string> } }
  assert.equal(await noteHandler(async () => 'acme/shop')(e), undefined)
  assert.deepEqual(e.systemPromptOptions.sections, { other: 'kept', pullywog: modelNote('acme/shop') })
  assert.match('pullywog', /^[a-z][a-z0-9_-]*$/)
  // gh never answers: the note goes without the repo once the wait is over.
  const slow = { systemPromptOptions: {} as { sections?: Record<string, string> } }
  await noteHandler(() => new Promise(() => {}), 20)(slow)
  assert.equal(slow.systemPromptOptions.sections?.pullywog, modelNote(null))
})

// claude/register.tsx cannot import pi/prs.ts: its copy of the help must not drift.
test('claude/register.tsx holds the same help text as pi/prs.ts', () => {
  const block = (file: string) => {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8')
    const m = /\/\/ ---- shared help: begin ----\n[\s\S]*?\/\/ ---- shared help: end ----\n/.exec(src)
    assert.ok(m, `${file} has no shared help block`)
    return m[0]
  }
  const pi = block('./prs.ts')
  assert.ok(pi.includes('function helpLines(') && pi.includes('function githubLine('))
  assert.equal(block('../claude/register.tsx'), pi)
})

test('/pullywog reads its subcommand: none or help, track, untrack, anything else unknown', () => {
  assert.deepEqual(parseCommand(''), { sub: 'help', rest: '' })
  assert.deepEqual(parseCommand('  HELP '), { sub: 'help', rest: '' })
  assert.deepEqual(parseCommand('track'), { sub: 'track', rest: '' })
  assert.deepEqual(parseCommand('Track  acme/shop#58 '), { sub: 'track', rest: 'acme/shop#58' })
  assert.deepEqual(parseCommand('untrack #12'), { sub: 'untrack', rest: '#12' })
  assert.deepEqual(parseCommand('#12'), { sub: 'unknown', word: '#12' })
  assert.equal(unknownLine('trak'), `unknown: trak · ${USAGE}`)
  assert.ok(unknownLine('x'.repeat(200)).length <= HELP_WIDTH)
})
