import { expect, mock, test } from 'claude-code/testing'

const PR = {
  __typename: 'PullRequest', number: 1319, title: 'fix: round VAT per line', url: 'https://github.com/acme/pos-api/pull/1319',
  state: 'OPEN', isDraft: false, author: { login: 'lgreen' }, additions: 184, deletions: 37, changedFiles: 9, reviewDecision: 'CHANGES_REQUESTED',
  createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), mergedAt: null, closedAt: null,
  statusCheckRollup: { contexts: { totalCount: 2, checkRunCountsByState: [{ state: 'SUCCESS', count: 1 }, { state: 'FAILURE', count: 1 }], statusContextCountsByState: [], nodes: [{ __typename: 'CheckRun', name: 'build', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'e2e / it-receipts', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/pos-api/actions/runs/7/job/9' }] } },
  latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'mrossi' } }, { state: 'CHANGES_REQUESTED', author: { login: 'me' } }] },
  reviewThreads: { nodes: [{ isResolved: false, path: 'src/Vat.cs', line: 88 }, { isResolved: true, path: 'src/A.cs', line: 1 }] },
  files: { nodes: [{ path: 'src/Vat.cs', additions: 92, deletions: 21 }] },
}
const MERGED = { ...PR, number: 1307, title: 'feat: export (#1250, other/lib#3)', url: 'https://github.com/acme/pos-api/pull/1307', state: 'MERGED', mergedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(), statusCheckRollup: null }
const ISSUE = { __typename: 'Issue', number: 1250, title: 'Till says what is missing', url: 'https://github.com/acme/pos-api/issues/1250', state: 'OPEN', stateReason: null, author: { login: 'kpark' }, comments: { totalCount: 4 }, createdAt: PR.createdAt, closedAt: null }

const message = (text: string) => ({
  plugin: 'pullywog',
  component: 'AssistantMessage',
  requestId: 'msg-1',
  surface: 'terminal',
  viewport: { columns: 120, rows: 40 },
  props: { text, isFirstOfReply: true },
}) as const

// A row as the terminal shows it: a plain hotkey Button draws as `o: open`, the engine's prefix
// and its label, whatever children it has.
type Drawn = { type?: string; props?: Record<string, unknown>; children?: unknown[] } | string
const shown = (n: unknown): string => {
  if (typeof n === 'string') return n
  const d = n as Exclude<Drawn, string>
  if (d.type === 'Button' && d.props?.hotkey) return `${d.props.hotkey}: ${d.props.label}`
  return (d.children ?? []).map(shown).join('')
}
// The band's drawn rows: one per child of its column.
const bandRows = async (ui: { find: (q: { key: string }) => Promise<{ children: unknown[] } | undefined> }) => ((await ui.find({ key: 'pullywog-band' }))?.children ?? []).map(shown)

const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })

test('draws references in text and in a table with a dot, a link and the mockup card', async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE, n1307: MERGED } } }))
  })

  const text = 'Only [#1319](https://github.com/acme/pos-api/pull/1319) is **blocked** (acme/pos-api#1250).\n\n| # | State | Title |\n|---|---|---|\n| [1307](https://github.com/acme/pos-api/pull/1307) | merged | feat: export (acme/pos-api#1250) |\n\n```\nacme/pos-api#42 stays\n```'
  const ui = await $.ui.mount(message(text))
  await clock.settle()
  await clock.settle()

  // The token is read for the direct path; with no http mock the query falls back to gh.
  // Each reference names its repo: no need to ask gh for the folder's.
  expect(runs.map((r) => r.slice(0, 3))).toEqual([['gh', 'auth', 'token'], ['gh', 'api', 'graphql']])
  expect(await ui.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: '[1307](https://github.com/acme/pos-api/pull/1307)' })).toBeDefined()
  expect(await ui.findAll({ type: 'Markdown', text: '[acme/pos-api#1250](https://github.com/acme/pos-api/issues/1250)' })).toHaveLength(2)
  expect(await ui.find({ type: 'Markdown', text: '```\nacme/pos-api#42 stays\n```' })).toBeDefined()

  // The card, drawn hidden until hovered.
  expect(await ui.find({ type: 'Text', text: ' Open ' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'fix: round VAT per line' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'e2e / it-receipts' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '● changes requested by you' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '1 open review thread' })).toBeDefined()
  const links = (await ui.findAll({ type: 'Link' })).map((l) => l.props.href)
  expect(links).toContain('https://github.com/lgreen') // the author
  // No solid underline on a card link: the terminal draws its own dotted one under a hyperlink.
  expect((await ui.find({ type: 'Text', text: '@lgreen' }))?.props.underline).toBeFalsy()
  expect(links).toContain('https://github.com/mrossi') // a reviewer
  expect(links).toContain(PR.url)
  expect(links).toContain('https://github.com/acme/pos-api') // the repo in the header
  expect(links).toContain(`${PR.url}/files`)
  expect(links).toContain(`${PR.url}/checks`)
  expect(links).toContain('https://github.com/acme/pos-api/actions/runs/7/job/9') // the failing check's run
  // References inside a title are links too: same repo, then another repo.
  expect(links).toContain('https://github.com/acme/pos-api/issues/1250')
  expect(links).toContain('https://github.com/other/lib/issues/3')

  // A plain click on a reference tracks it (the band test covers that); the transcript opens nothing.
  const link = await ui.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })
  expect(link?.props.pressableLinks).toEqual([PR.url])
})

test('shows a GitHub error page as a short failure, never as the JSON parse error', async ($, on) => {
  const clock = mock.clock(on)
  const page = '<html>\r\n<head><title>502 Bad Gateway</title></head></html>'
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : { value: { exitCode: 1, stdout: page, stderr: 'gh: HTTP 502\n', isStdoutTruncated: false, isStderrTruncated: false } }))
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text))
  expect(texts.filter((t) => t.startsWith('x'))).toHaveLength(1)
  expect(JSON.stringify(ui.tree ?? texts)).not.toContain('SyntaxError')
  // Gray, as the dot of an answer that did not refresh: GitHub failed, the PR did not.
  expect((await ui.find({ type: 'Text', text: 'x ' }))?.props.color).toBe('ansi256(8)')
})

test('wraps a card row whose word fills the row exactly', async ($, on) => {
  const clock = mock.clock(on)
  // 62 letters fill a card row; the space after them once looped forever and crashed the hooks worker.
  const title = `${'a'.repeat(62)} b ${'c'.repeat(70)}`
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: { ...PR, title } } } }))))
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: 'a'.repeat(62) })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'b' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'c'.repeat(62) })).toBeDefined()
})

test('keeps bold, italic and code around a reference inside them', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))))
  const text = '- **`AGENTS.md`**: the section\n- **PR [#1319](https://github.com/acme/pos-api/pull/1319), now 3 files:** market_it_work, `validate/stage.md` and *also [#1319](https://github.com/acme/pos-api/pull/1319) here*'
  const ui = await $.ui.mount(message(text))
  await clock.settle()
  await clock.settle()

  const texts = await ui.findAll({ type: 'Text' })
  // No marker is left as text: the reported bug drew `**PR`.
  expect(texts.filter((t) => /\*\*|(^|\s)\*\w/.test(String(t.text)))).toEqual([])
  const style = (word: string) => texts.find((t) => t.text === word)?.props
  expect(style('PR ')).toMatchObject({ bold: true })
  expect(style('files:')).toMatchObject({ bold: true })
  expect(style('market_it_work, ')?.bold).toBeFalsy() // snake_case is no italic marker
  expect(style('AGENTS.md')).toMatchObject({ bold: true, color: 'ansi256(6)' }) // code inside bold
  expect(style('validate/stage.md')).toMatchObject({ color: 'ansi256(6)' })
  expect(style('also ')).toMatchObject({ italic: true })
  expect(await ui.findAll({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })).toHaveLength(2)
})

test('draws a table with references inside Claude Code borders, wrapping long cells', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))))
  const long = 'a title long enough to wrap over several lines in a narrow terminal for sure (acme/pos-api#1250)'
  const ui = await $.ui.mount({ ...message(`| # | Title |\n|---|---|\n| [#1319](https://github.com/acme/pos-api/pull/1319) | ${long} |`), viewport: { columns: 40, rows: 40 } })
  await clock.settle()
  await clock.settle()
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text))
  expect(texts.filter((t) => t.startsWith('┌'))).toHaveLength(1)
  expect(texts.filter((t) => t.startsWith('├'))).toHaveLength(1)
  expect(texts.filter((t) => t.startsWith('└'))).toHaveLength(1)
  expect(texts.find((t) => t.startsWith('┌'))!.length).toBeLessThanOrEqual(38) // 40 columns less the reply's indent
  // The title wraps: one left bar per drawn line, the header line and at least three title lines.
  expect(texts.filter((t) => t === '│ ').length).toBeGreaterThanOrEqual(4)
  expect(await ui.find({ type: 'Markdown', text: '[acme/pos-api#1250](https://github.com/acme/pos-api/issues/1250)' })).toBeDefined()
  expect(texts.some((t) => t.includes('ctrl+click'))).toBe(false) // the card has no hint row
})

test('treats a markdown link to a PR or issue as a reference, in text and in a table', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))))
  const text = 'See [PR 1319](https://github.com/acme/pos-api/pull/1319).\n\n| Issue | PR | Notes |\n|---|---|---|\n| acme/pos-api#1250 a till | [#1319](https://github.com/acme/pos-api/pull/1319) | [docs](https://example.com/x) |'
  const ui = await $.ui.mount(message(text))
  await clock.settle()
  await clock.settle()
  // Each PR link is drawn as a reference: the state dot, then its own label as the link.
  const textLink = await ui.find({ type: 'Markdown', text: '[PR 1319](https://github.com/acme/pos-api/pull/1319)' })
  expect(String(textLink?.props.key)).toMatch(/-link-/) // a reference's link, with its click handler
  expect(await ui.findAll({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })).toHaveLength(1)
  const dots = (await ui.findAll({ type: 'Text', text: '⬤ ' })).length
  expect(dots).toBe(3) // PR 1319 in the text, acme/pos-api#1250 and #1319 in the table
  // Any other link stays a plain link.
  expect(await ui.find({ type: 'Markdown', text: '[docs](https://example.com/x)' })).toBeDefined()
})

test('leaves a numbered column and numbers GitHub does not know as plain text', async ($, on) => {
  const clock = mock.clock(on)
  // GitHub answers null and a NOT_FOUND for #999: no such PR or issue.
  const notFound = { type: 'NOT_FOUND', path: ['repository', 'n999'], message: 'Could not resolve to an issue or pull request with the number of 999.' }
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n999: null } }, errors: [notFound] }))))
  const rows = '| # | Card |\n|---|---|\n| 7 | One row |\n| 8 | Two rows |\n| 9 | GitHub card |'
  const ui = await $.ui.mount(message(`${rows}\n\nSee [#1319](https://github.com/acme/pos-api/pull/1319) and [#999](https://github.com/acme/pos-api/pull/999).`))
  await clock.settle()
  await clock.settle()
  // No reference in it: the table stays Claude Code's own.
  expect(await ui.find({ type: 'Markdown', text: rows })).toBeDefined()
  expect(await ui.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '#999' })).toBeDefined()
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text))
  expect(texts.filter((t) => t.startsWith('⬤'))).toHaveLength(1) // only #1319
  // One cross only: #1319's card lists its failing check; #999 gets no failed-lookup cross.
  expect(texts.filter((t) => t.startsWith('x'))).toHaveLength(1)
})

// A bare number names no repo: in a reply it is as often a forum post or another project's PR.
test('a bare #N and a PR column of numbers get no dot and no query', async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    return e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1: PR, n12: PR, n1465: PR } } }))
  })
  const fetches: string[] = []
  on('http.fetch', ($, e) => (fetches.push(e.url), { value: { status: 200, ok: true, headers: {}, text: '{}' } }))
  let serial = 0
  for (const text of ['Read forum post #1 first.', 'Step #12, then closure #1.', 'Qonto invoice dialog (#2520) and #1465.', '| PR | Title |\n|---|---|\n| 1465 | a fix |\n| 12 | docs |', '| Issue | Title |\n|---|---|\n| #1 | a bug |']) {
    const ui = await $.ui.mount({ ...message(text), requestId: `bare-${serial++}` })
    await clock.settle()
    await clock.settle()
    expect(await ui.findAll({ type: 'Text', text: '⬤ ' })).toHaveLength(0)
  }
  expect(runs.filter((r) => r[1] === 'api')).toEqual([])
  expect(fetches).toEqual([])
})

test('tells the model to name the repo of each reference, with the folder\'s repo when gh knows it', async ($, on) => {
  mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok('{}')))
  on('prompt.context', ($, e) => ({ blocks: e.blocks }))
  const out = await $.prompt.context({ blocks: [{ name: 'currentDate', text: 'today' }] })
  expect(out.blocks[0]).toEqual({ name: 'currentDate', text: 'today' })
  expect(out.blocks[1]!.name).toBe('pullywog')
  expect(out.blocks[1]!.text).toMatch(/markdown link .*owner\/repo#1234.*a bare #1234 stays plain text\. This folder's GitHub repo is acme\/pos-api\.$/)
})

test('the note to the model goes without the repo when gh does not answer within 2 s', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', () => new Promise(() => {}) as never)
  on('prompt.context', ($, e) => ({ blocks: e.blocks }))
  const pending = $.prompt.context({ blocks: [] })
  await clock.advance(2000)
  const out = await pending
  expect(out.blocks).toHaveLength(1)
  expect(out.blocks[0]!.text).toMatch(/a bare #1234 stays plain text\.$/)
})

test('the note to the model names no repo outside one', async ($, on) => {
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('prompt.context', ($, e) => ({ blocks: e.blocks }))
  // A note from an earlier answer is replaced, never doubled.
  const out = await $.prompt.context({ blocks: [{ name: 'pullywog', text: 'old' }] })
  expect(out.blocks).toHaveLength(1)
  expect(out.blocks[0]!.text).toMatch(/a bare #1234 stays plain text\.$/)
})

test('draws the GitHub-style card when cardStyle is github', { options: { cardStyle: 'github' } }, async ($, on) => {
  const clock = mock.clock(on)
  const pr = { ...PR, headRefName: 'fix/vat', baseRefName: 'main' }
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: pr } } }))))
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text))
  // The repo and the day it was opened, the title and number, the branches, then the review and checks.
  expect(texts).toContain('acme/pos-api')
  expect(texts.some((t) => /^ on [A-Z][a-z]{2} \d{1,2}$/.test(t))).toBe(true)
  expect(texts).toContain('fix: round VAT per line')
  expect(texts).toContain('#1319')
  expect(texts).toContain('fix/vat')
  expect(texts).toContain('main')
  expect(texts).toContain('opened by ') // the footer opens with the author, as design 9c
  expect(texts).toContain('@lgreen')
  expect(texts).toContain('● you requested changes')
  expect(texts).toContain('x 1 of 2 checks')
  // None of the full card's badge, size or thread rows.
  expect(texts.some((t) => t === ' Open ' || t.includes('open review thread') || t.includes('files'))).toBe(false)
  const links = (await ui.findAll({ type: 'Link' })).map((l) => l.props.href)
  expect(links).toEqual(expect.arrayContaining(['https://github.com/acme/pos-api', PR.url, 'https://github.com/acme/pos-api/tree/fix/vat', `${PR.url}/checks`, 'https://github.com/lgreen']))
})

test('moves the checks to their own row when a long login fills the GitHub-style footer', { options: { cardStyle: 'github' } }, async ($, on) => {
  const clock = mock.clock(on)
  const pr = { ...PR, author: { login: 'danielscainifiskaltrust-long' }, latestReviews: { nodes: [{ state: 'APPROVED', author: { login: 'me' } }] } }
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: pr } } }))))
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const texts = (await ui.findAll({ type: 'Text' })).map((t) => String(t.text))
  expect(texts).toContain('✓ you approved')
  expect(texts).toContain('x 1 of 2 checks') // whole, on its own row
})

test('a click tracks a PR in the band above the prompt, with actions for the selected chip', async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  const stdins: string[] = []
  // The first powershell.exe call fails, as on a machine without Windows PowerShell.
  let powershellWorks = true
  const copies: string[] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[0] === 'powershell.exe') {
      stdins.push(String(e.init?.stdin ?? ''))
      return powershellWorks ? ok('') : { value: { exitCode: 1, stdout: '', stderr: 'not found', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'api') return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))
    return ok('')
  })
  on('ui.toast', () => ({ value: undefined }))
  on('ui.copy', ($, e) => (copies.push(e.text), { value: { isCopied: true } }) as never)
  const reply = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const link = await reply.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })
  await reply.press({ key: String(link?.props.key), link: { href: PR.url } })

  const bandInput = {
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as const
  const band = await $.ui.mount(bandInput as never)
  await clock.settle()
  // The click tracked #1319 and selected it: its chip and the hotkey row show.
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeDefined()
  // Design R1: a ▎ in the theme's suggestion color marks the selected chip; the chip is the dot,
  // number and title only; the dotted top line counts the PRs, with [-]. No fill or underline anywhere.
  const texts = await band.findAll({ type: 'Text' })
  const said = texts.map((t) => String(t.text))
  expect(texts.find((t) => String(t.text) === '▎')?.props.color).toBe('suggestion')
  expect(said).toContain('#1319')
  expect(said).toContain(' fix: round VAT per line')
  expect(said).not.toContain('waiting   ')
  expect(texts.some((t) => t.props.backgroundColor || t.props.underline)).toBe(false)
  const lineOf = async (key: string) => (await band.find({ key }))
  expect(said.slice(said.indexOf('┈┈ '), said.indexOf('┈┈ ') + 3).join('')).toBe('┈┈ tracked prs · 1')
  // 115 body columns: two of indent, then the top line runs to the band's edge.
  const topLine = (await bandRows(band))[0]!
  // No fold of ours: the engine's [-] folds the band, so the top line is plain text to its end.
  expect(topLine).toMatch(/^┈┈ tracked prs · 1 ┈+$/)
  expect(2 + topLine.length).toBe(115)
  expect(await lineOf('pullywog-fold')).toBeUndefined()
  // One blank row above the top line, where the engine draws its own [-].
  expect((await band.findAll({ type: 'Box' })).filter((b) => b.props.marginTop === 1)).toHaveLength(1)
  // The bottom line: the selected PR's number, author, age and checks, then its keys as the engine
  // draws them, on one row of 115 cells: the checks shorten to a count in their color, then the author and age.
  const rows = await bandRows(band)
  const bottom = rows.at(-1)!
  expect(2 + bottom.length).toBeLessThanOrEqual(115)
  expect(bottom).toMatch(/^┈┈ #1319 lgr… · ✗ 1\/2 · a: approve · r: request changes · f: re-run failed · o: open · c: copy link · x: remove ┈*$/)
  expect(texts.find((t) => String(t.text) === '✗ 1/2')?.props.color).toBe('ansi256(1)')
  for (const r of rows) expect(r.length).toBeLessThanOrEqual(115)
  const hotkeys = (await band.findAll({ type: 'Button' })).flatMap((b) => (b.props.hotkey ? [`${b.props.hotkey}: ${b.props.label}`] : []))
  expect(hotkeys).toEqual(['a: approve', 'r: request changes', 'f: re-run failed', 'o: open', 'c: copy link', 'x: remove'])

  // c: the link as rich text (the clipboard's HTML format) and as plain text, through Windows PowerShell.
  await band.press({ key: 'pullywog-c' })
  await clock.settle()
  const sent = JSON.parse(stdins[0]!) as { html: string; text: string }
  expect(sent.text).toBe(`fix: round VAT per line (#1319)\n${PR.url}`)
  const fragment = `<a href="${PR.url}">fix: round VAT per line</a> acme/pos-api#1319`
  expect(sent.html).toContain(`<!--StartFragment-->${fragment}<!--EndFragment-->`)
  // The header's offsets point at the fragment (all ASCII here, so bytes are characters).
  const start = Number(/StartFragment:(\d+)/.exec(sent.html)![1])
  const end = Number(/EndFragment:(\d+)/.exec(sent.html)![1])
  expect(sent.html.slice(start, end)).toBe(fragment)
  expect(copies).toEqual([])
  // Without Windows PowerShell it falls back to Claude Code's own copy, plain text.
  powershellWorks = false
  await band.press({ key: 'pullywog-c' })
  await clock.settle()
  expect(copies).toEqual([`fix: round VAT per line (#1319)\n${PR.url}`])

  // f: the failing check's run (…/actions/runs/7) is re-run, failed jobs only.
  await band.press({ key: 'pullywog-f' })
  await clock.settle()
  expect(runs).toContainEqual(['gh', 'run', 'rerun', '7', '--failed', '--repo', 'acme/pos-api'])

  // a: approving takes two presses; only the second runs gh.
  await band.press({ key: 'pullywog-a' })
  expect(runs.some((r) => r[1] === 'pr' && r[2] === 'review')).toBe(false)
  expect((await band.find({ key: 'pullywog-a' }))?.props.label).toBe('press again to approve')
  // Armed, the longer label still fits the one row.
  expect((await bandRows(band)).at(-1)!.length).toBeLessThanOrEqual(113)
  expect((await bandRows(band)).at(-1)).toMatch(/a: press again to approve · .*x: remove/)
  await band.press({ key: 'pullywog-a' })
  await clock.settle()
  expect(runs).toContainEqual(['gh', 'pr', 'review', '1319', '--repo', 'acme/pos-api', '--approve'])

  // o opens it in the browser through gh.
  await band.press({ key: 'pullywog-o' })
  await clock.settle()
  expect(runs).toContainEqual(['gh', 'pr', 'view', '1319', '--repo', 'acme/pos-api', '--web'])

  // x removes it, and the band goes away with the last chip.
  await band.press({ key: 'pullywog-x' })
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeUndefined()
})

test('keeps tracked PRs per session when shareTracked is off', { options: { shareTracked: false } }, async ($, on) => {
  const clock = mock.clock(on)
  const day = 86_400_000
  // The store as a plain object, so the test can read back what the mod wrote.
  const store: Record<string, unknown> = {
    tracked: [{ repo: 'acme/pos-api', number: 1 }], // the one list 0.4 and 0.5 shared
    'tracked.other': { at: Date.now() - day, items: [{ repo: 'acme/pos-api', number: 1250 }] },
    'tracked.old': { at: Date.now() - 30 * day, items: [{ repo: 'acme/pos-api', number: 2 }] },
  }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-a' }))
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))))
  const bandInput = {
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as const
  const band = await $.ui.mount(bandInput as never)
  await clock.settle()
  // Nothing of the other session, nor of the old shared list.
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1250' })).toBeUndefined()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1' })).toBeUndefined()

  const reply = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const link = await reply.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })
  await reply.press({ key: String(link?.props.key), link: { href: PR.url } })
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeDefined()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1250' })).toBeUndefined()

  // Saved under this session; the shared list and the idle session's list are gone, the recent one stays.
  expect((store['tracked.session-a'] as { items: unknown[] }).items).toEqual([{ repo: 'acme/pos-api', number: 1319 }])
  expect(store.tracked).toBeUndefined()
  expect(store['tracked.old']).toBeUndefined()
  expect(store['tracked.other']).toBeDefined()
})

test('shares tracked PRs per repo and groups them: needs you, waiting, done', async ($, on) => {
  const clock = mock.clock(on)
  const MINE = { ...PR, number: 1400, title: 'feat: export the day', url: 'https://github.com/acme/pos-api/pull/1400', author: { login: 'me' }, reviewDecision: null, latestReviews: { nodes: [] } }
  const ASKED = { ...PR, reviewRequests: { nodes: [{ requestedReviewer: { login: 'me' } }] } }
  const store: Record<string, unknown> = {
    // Tracked in another session of this repo: this one shows it.
    'tracked.repo.acme/pos-api': { at: Date.now(), items: [1250, 1307, 1319, 1400].map((number) => ({ repo: 'acme/pos-api', number })) },
    'tracked.repo.acme/other': { at: Date.now(), items: [{ repo: 'acme/other', number: 5 }] },
  }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-b' }))
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: ASKED, n1250: ISSUE, n1307: MERGED, n1400: MINE } } }))))
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/other#5' })).toBeUndefined()
  // #1319 asks for your review and #1400 is yours with a failing check: they need you. The open
  // issue waits. #1307 is merged. The band keeps that order, with no group labels; the top line
  // counts the two that need you in the warn color.
  const texts = await band.findAll({ type: 'Text' })
  const said = texts.map((t) => String(t.text))
  const at = (s: string) => said.indexOf(s)
  expect(at('needs you ')).toBe(-1)
  expect(texts.find((t) => String(t.text) === ' · 2 need you')?.props.color).toBe('ansi256(3)')
  expect(at('#1319')).toBeGreaterThanOrEqual(0)
  expect(at('#1319')).toBeLessThan(at('#1400'))
  expect(at('#1400')).toBeLessThan(at('#1250'))
  expect(at('#1250')).toBeLessThan(at('#1307'))
  // Nothing selected: the bottom line is a bare dotted rule across the band.
  expect(said.at(-1)).toBe('┈'.repeat(113))
  // Three to a row; each column as wide as its longest chip and a gap of 3.
  const rows = (await band.findAll({ type: 'Box' })).filter((b) => b.props.paddingLeft === 1)
  expect(rows).toHaveLength(2)

  // x removes the selected chip from the repo's list, which every session of the repo reads.
  const lines = async () => (await bandRows(band)).length
  const before = await lines()
  await band.press({ key: 'pullywog-select-acme/pos-api#1250' })
  // Selecting fills the bottom line and adds no row; an issue has no checks to word.
  expect(await lines()).toBe(before)
  expect((await bandRows(band)).at(-1)).toMatch(/^┈┈ #1250 kpark · 2d · o: open · c: copy link · x: remove ┈+$/)
  await band.press({ key: 'pullywog-x' })
  await clock.settle()
  expect((store['tracked.repo.acme/pos-api'] as { items: { number: number }[] }).items.map((t) => t.number)).toEqual([1307, 1319, 1400])
  expect(store['tracked.session-b']).toBeUndefined()

  // Another session removes #1319. This one's copy still holds it; removing #1307 here must not
  // write #1319 back.
  const numbers = () => (store['tracked.repo.acme/pos-api'] as { items: { number: number }[] }).items.map((t) => t.number)
  store['tracked.repo.acme/pos-api'] = { at: Date.now(), items: [1307, 1400].map((number) => ({ repo: 'acme/pos-api', number })) }
  await band.press({ key: 'pullywog-select-acme/pos-api#1307' })
  await band.press({ key: 'pullywog-x' })
  await clock.settle()
  expect(numbers()).toEqual([1400])
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeUndefined()

  // An idle session picks another session's change up on the timer, with no redraw of its own.
  store['tracked.repo.acme/pos-api'] = { at: Date.now(), items: [] }
  await clock.advance(5_000)
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1400' })).toBeUndefined()
})

test('a folder outside git keeps one tracked list for its sessions', async ($, on) => {
  const clock = mock.clock(on)
  const store: Record<string, unknown> = { 'tracked.dir./work/notes': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-c' }))
  on('session.cwd', () => ({ value: '/work/notes' }))
  // gh finds no repo here.
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? { value: { exitCode: 1, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } } : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))))
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeDefined()
})

test('a session that moves to another folder switches to that folder\'s tracked list', async ($, on) => {
  const clock = mock.clock(on)
  const store: Record<string, unknown> = {
    'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] },
    'tracked.dir./work/notes': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1250 }] },
  }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('session.id', () => ({ value: 'session-d' }))
  let cwd = '/work/pos'
  on('session.cwd', () => ({ value: cwd }))
  // Only /work/pos is a clone of acme/pos-api; /work/notes is no git repo.
  on('process.run', ($, e) => {
    if (e.argv[1] !== 'repo') return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))
    return e.init?.cwd === '/work/pos' ? ok('acme/pos-api\n') : { value: { exitCode: 1, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeDefined()

  // /cd to a folder outside git: the timer that rereads the shared list picks the folder's list.
  cwd = '/work/notes'
  await clock.advance(5_000)
  await clock.settle()
  await clock.settle()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1250' })).toBeDefined()
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeUndefined()
})

test('sends the query on stdin, so 40 references fit past the Windows command-line limit', async ($, on) => {
  const clock = mock.clock(on)
  const calls: { argv: string[]; stdin: string }[] = []
  on('process.run', ($, e) => {
    calls.push({ argv: [...e.argv], stdin: String(e.init?.stdin ?? '') })
    return e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))
  })
  const numbers = Array.from({ length: 40 }, (_, i) => 1300 + i)
  await $.ui.mount(message(numbers.map((n) => `acme/pos-api#${n}`).join(', ')))
  await clock.settle()
  await clock.settle()
  const graphql = calls.filter((c) => c.argv[1] === 'api')
  expect(graphql).toHaveLength(1)
  expect(graphql[0]!.argv).toEqual(['gh', 'api', 'graphql', '--input', '-'])
  const query = (JSON.parse(graphql[0]!.stdin) as { query: string }).query
  expect(query.length).toBeGreaterThan(32_767)
  expect(numbers.every((n) => query.includes(`n${n}: issueOrPullRequest(number: ${n})`))).toBe(true)
})

test('leaves a message without references to Claude Code', async ($, on) => {
  on('process.run', () => {
    throw new Error('gh must not run')
  })
  const ui = await $.ui.mount(message('## Heading\nNo references, only a [link](https://x.y/#3).\n\n| Count |\n|---|\n| 12 |'))
  expect(await ui.find({ type: 'Markdown' })).toBeUndefined()
})

test('the band never draws wider than a narrow body, six to a row asked or not', { options: { bandPerRow: 6 } }, async ($, on) => {
  const clock = mock.clock(on)
  const MINE = { ...PR, number: 1400, title: 'feat: export the day', url: 'https://github.com/acme/pos-api/pull/1400', author: { login: 'me' }, reviewDecision: null, latestReviews: { nodes: [] } }
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [1250, 1307, 1319, 1400].map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE, n1307: MERGED, n1400: MINE } } }))))
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 80, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 75 },
  } as never)
  await clock.settle()
  await clock.settle()
  // 2 cells of indent sit before the top and bottom lines, 1 before the chip rows.
  const fits = async () => {
    const rows = await bandRows(band)
    rows.forEach((r, i) => expect(r.length + (i === 0 || i === rows.length - 1 ? 2 : 1)).toBeLessThanOrEqual(75))
    return rows
  }
  // Four chips do not fit one row of 75 cells: they wrap to more rows, none wider than the body.
  expect((await fits()).length).toBeGreaterThan(3)
  await band.press({ key: 'pullywog-select-acme/pos-api#1319' })
  // Selected at 75 cells: keys go from the end, x: remove stays.
  const bottom = (await fits()).at(-1)!
  expect(bottom).toMatch(/x: remove/)
  expect(bottom).not.toMatch(/c: copy link/)
})

test('a ⇡ on your own PR: green when ready, yellow when unstable; a red ⇞ on conflicts; none once merged', async ($, on) => {
  const clock = mock.clock(on)
  // #1 has the longest title of its column, so its column's width comes from the chip with the ⇡.
  const own = (number: number, mergeStateStatus: string | null, over: Record<string, unknown> = {}) =>
    ({ ...PR, number, title: number === 1 ? 'own 1 with a title long enough to be cut in a narrow band' : `own ${number}`, url: `https://github.com/acme/pos-api/pull/${number}`, author: { login: 'me' }, mergeStateStatus, ...over })
  const repository = {
    n1: own(1, 'CLEAN'), n2: own(2, 'BLOCKED'), n3: own(3, 'BEHIND'), n4: own(4, 'UNSTABLE'), n5: own(5, 'DIRTY'),
    n6: own(6, 'CLEAN', { isDraft: true }), n7: own(7, null), n8: { ...own(8, 'CLEAN'), author: { login: 'lgreen' } }, n1250: ISSUE,
    n9: own(9, 'HAS_HOOKS'), n10: own(10, 'UNKNOWN', { state: 'MERGED', mergedAt: MERGED.mergedAt }), n11: { ...own(11, 'UNSTABLE'), author: { login: 'lgreen' } },
    n12: { ...own(12, 'UNKNOWN', { state: 'MERGED', mergedAt: MERGED.mergedAt }), author: { login: 'lgreen' } }, n13: own(13, 'UNSTABLE', { isDraft: true }),
    n14: own(14, 'CLEAN', { state: 'CLOSED', closedAt: MERGED.mergedAt }), n15: { ...own(15, 'DIRTY'), author: { login: 'lgreen' } },
    n16: own(16, 'DIRTY', { state: 'MERGED', mergedAt: MERGED.mergedAt }),
  }
  const numbers = [1, 2, 3, 4, 5, 6, 7, 8, 1250, 9, 10, 11, 12, 13, 14, 15, 16]
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: numbers.map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository } }))))
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 80, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 75 },
  } as never)
  await clock.settle()
  await clock.settle()
  const chipText = async (n: number) => (await band.find({ key: `pullywog-select-acme/pos-api#${n}` }))!.children.map(shown).join('')
  const one = await chipText(1)
  // Cut to fit 75 cells, the ⇡ stays after the …, green and bold.
  expect(one).toMatch(/… ⇡ *$/)
  // The ⇡'s color and weight on chip n, or undefined when it has none.
  const markOf = async (n: number) => {
    const walk = (d: unknown): [unknown, unknown, unknown] | undefined => {
      if (!d || typeof d !== 'object') return undefined
      const e = d as { type?: string; props?: Record<string, unknown>; children?: unknown[] }
      if (e.type === 'Text' && [' ⇡', ' ⇞'].includes((e.children ?? []).join(''))) return [(e.children ?? []).join('').trim(), e.props?.color, e.props?.bold]
      for (const c of e.children ?? []) { const hit = walk(c); if (hit) return hit }
      return undefined
    }
    return walk(await band.find({ key: `pullywog-select-acme/pos-api#${n}` }))
  }
  expect(await markOf(1)).toEqual(['⇡', 'ansi256(2)', true])
  expect(await markOf(9)).toEqual(['⇡', 'ansi256(2)', true])
  expect(await markOf(4)).toEqual(['⇡', 'ansi256(3)', true])
  expect(await markOf(5)).toEqual(['⇞', 'ansi256(1)', true])
  for (const n of [2, 3, 6, 7, 8, 1250, 10, 11, 12, 13, 14, 15, 16]) expect(await chipText(n)).not.toMatch(/[⇡⇞]/)
  const rows = await bandRows(band)
  // The ⇡ counts in its column's width: the full 3-cell gap follows it before the next chip.
  expect(rows[1]).toMatch(/⇡ {3}[ ▎]⬤/)
  rows.forEach((r, i) => expect(r.length + (i === 0 || i === rows.length - 1 ? 2 : 1)).toBeLessThanOrEqual(75))
})

test('no ⇞ on your own PR with conflicts while the viewer is unknown', async ($, on) => {
  const clock = mock.clock(on)
  const dirty = { ...PR, author: { login: 'me' }, mergeStateStatus: 'DIRTY' }
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok(JSON.stringify({ data: { viewer: null, repository: { n1319: dirty } } }))))
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect((await band.find({ key: 'pullywog-select-acme/pos-api#1319' }))!.children.map(shown).join('')).toContain('fix: round VAT per line')
  expect((await bandRows(band)).join('\n')).not.toContain('⇞')
})

test('no ⇡ while the viewer is unknown; an idle band asks every 10 s while busy, every 5 min once settled', async ($, on) => {
  const clock = mock.clock(on)
  const clean = { ...PR, author: { login: 'me' }, mergeStateStatus: 'CLEAN' }
  let asked = 0
  let status = 'UNKNOWN'
  let viewer: { login: string } | null = null
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return { value: { exitCode: 1, stdout: '', stderr: 'not logged in', isStdoutTruncated: false, isStderrTruncated: false } }
    asked++
    return ok(JSON.stringify({ data: { viewer, repository: { n1319: { ...clean, mergeStateStatus: status } } } }))
  })
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  const marks = async () => (await band.findAll({ type: 'Text' })).filter((t) => String(t.text) === ' ⇡').length
  expect(asked).toBe(1)
  expect(await marks()).toBe(0)
  // UNKNOWN is busy: 10 s later the timer asks again without a redraw.
  status = 'CLEAN'
  await clock.advance(10_000)
  await clock.settle()
  expect(asked).toBe(2)
  // The viewer is still unknown: a CLEAN PR gets no ⇡ until GitHub names the viewer.
  expect(await marks()).toBe(0)
  // CLEAN, checks done, no review asked: settled, so the next ask comes after 5 minutes, not 10 s.
  viewer = { login: 'me' }
  await clock.advance(290_000)
  await clock.settle()
  expect(asked).toBe(2)
  await clock.advance(10_000)
  await clock.settle()
  expect(asked).toBe(3)
  expect(await marks()).toBe(1)
})

test('asks GitHub directly with the token from gh, once; re-reads it on 401; falls back to gh', async ($, on) => {
  const clock = mock.clock(on)
  const runs: string[][] = []
  const tokens = ['tok-1', 'tok-2']
  const body = JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1307: MERGED } } })
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return ok(`${tokens.shift() ?? ''}\n`)
    return ok(body)
  })
  const sent: { url: string; auth?: string; agent?: string }[] = []
  const queries: string[] = []
  let status = 200
  on('http.fetch', ($, e) => {
    const h = e.init?.headers ?? {}
    queries.push(String(e.init?.body))
    sent.push({ url: e.url, auth: h.Authorization, agent: h['User-Agent'] })
    if (status === 0) throw new Error('offline')
    if (status === -1) throw new TypeError('fetch failed')
    return { value: { status, ok: status === 200, headers: {}, text: status === 200 ? body : '{"message":"Bad credentials"}' } }
  })
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [1319, 1307].map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const toasts: string[] = []
  on('ui.toast', ($, e) => (toasts.push(JSON.stringify(e)), { value: undefined }) as never)
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  await clock.settle()
  await clock.settle()
  expect(sent).toEqual([{ url: 'https://api.github.com/graphql', auth: 'bearer tok-1', agent: 'pullywog' }])
  expect(runs.filter((r) => r[1] === 'api')).toHaveLength(0)
  expect(await band.find({ key: 'pullywog-select-acme/pos-api#1319' })).toBeDefined()
  // #1319 is settled (no pending checks, review decided): its repo waits 5 minutes. The merged
  // #1307 is left out of every poll.
  await clock.advance(60_000)
  expect(sent).toHaveLength(1)
  await clock.advance(250_000)
  await clock.settle()
  expect(sent).toHaveLength(2)
  expect(runs.filter((r) => r[1] === 'auth')).toEqual([['gh', 'auth', 'token', '--hostname', 'github.com']])
  // 401: read the token again and retry once; refused again, gh answers.
  status = 401
  await clock.advance(300_000)
  await clock.settle()
  expect(sent.slice(2).map((s) => s.auth)).toEqual(['bearer tok-1', 'bearer tok-2'])
  expect(runs.filter((r) => r[1] === 'auth')).toHaveLength(2)
  expect(runs.filter((r) => r[1] === 'api').at(-1)).toEqual(['gh', 'api', 'graphql', '--input', '-'])
  const ghCalls = () => runs.filter((r) => r[1] === 'api').length
  // Each later turn: whether it tried HTTP first, and whether gh answered.
  const turn = async () => {
    const [s, g] = [sent.length, ghCalls()]
    await clock.advance(300_000)
    await clock.settle()
    return [sent.length - s, ghCalls() - g]
  }
  // The refused token keeps HTTP off for 5 min, and the next turn falls on that edge.
  status = 200
  await turn()
  // http throws (no network): HTTP is tried, gh answers.
  status = 0
  expect(await turn()).toEqual([1, 1])
  // A redirect is not followed with the token on it: gh answers.
  status = 302
  expect(await turn()).toEqual([1, 1])
  // A TypeError (a build without $.http, or a failed fetch) turns HTTP off for 5 min, not for good.
  status = -1
  expect(await turn()).toEqual([1, 1])
  status = 200
  await turn()
  expect(await turn()).toEqual([1, 0])
  // The merged PR was never asked again: every query after the first names only #1319.
  expect(queries[0]).toContain('n1307:')
  expect(queries.slice(1).length).toBeGreaterThan(0)
  for (const q of queries.slice(1)) expect([q.includes('n1319:'), q.includes('n1307:')]).toEqual([true, false])
  // And the token is in no store value and no toast.
  expect(JSON.stringify(store)).not.toContain('tok-')
  expect(toasts.join('')).not.toContain('tok-')
})

const tracking = (on: Parameters<Parameters<typeof test>[1]>[1], numbers: number[]) => {
  const store: Record<string, unknown> = { 'tracked.repo.acme/pos-api': { at: Date.now(), items: numbers.map((number) => ({ repo: 'acme/pos-api', number })) } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
}
const bandEvent = {
  plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
  viewport: { columns: 120, rows: 40 },
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
} as never
const textOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text?: unknown }[]> }) => (await ui.findAll({ type: 'Text' })).map((t) => String(t.text)).join('\n')
const failed = (stderr: string) => ({ value: { exitCode: 1, stdout: '', stderr, isStdoutTruncated: false, isStderrTruncated: false } })

test('a busy repo that does not change backs off to 5 min, and the transcript asks no more than the band', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  let checks = PR.statusCheckRollup
  const waiting = () => ({ ...PR, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', statusCheckRollup: checks })
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: waiting() } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  // REVIEW_REQUIRED is busy, and nothing changes: 10 s, then 20 s, then 40 s...
  expect(await at(10_000)).toBe(1)
  expect(await at(10_000)).toBe(1)
  expect(await at(10_000)).toBe(2)
  expect(await at(30_000)).toBe(2)
  expect(await at(10_000)).toBe(3)
  // A check run starts: back to 10 s.
  checks = { contexts: { ...PR.statusCheckRollup.contexts, totalCount: 3 } }
  expect(await at(80_000)).toBe(4)
  expect(await at(10_000)).toBe(5)
})

test('your own PR that cannot merge yet is asked every 5 s with no backoff, until it is ready', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  let status = 'BLOCKED'
  const mine = () => ({ ...PR, author: { login: 'me' }, reviewDecision: status === 'CLEAN' ? 'APPROVED' : 'REVIEW_REQUIRED', mergeStateStatus: status, statusCheckRollup: null })
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: mine() } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  // Three minutes of REVIEW_REQUIRED that never changes: one ask every 5 s, no doubling.
  for (let i = 1; i <= 36; i++) expect(await at(5_000)).toBe(i)
  // Approved and CLEAN: ready, so it falls to the settled rate.
  status = 'CLEAN'
  expect(await at(5_000)).toBe(37)
  expect(await at(290_000)).toBe(37)
  expect(await at(10_000)).toBe(38)
})

test('your own tracked PR with a yellow ⇡ can merge: it backs off from 10 s like any busy PR', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  const unstable = { ...PR, author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'UNSTABLE', statusCheckRollup: null }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: unstable } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  expect(await at(5_000)).toBe(0)
  expect(await at(5_000)).toBe(1)
  expect(await at(10_000)).toBe(1)
  expect(await at(10_000)).toBe(2)
})

test('your own PR that only shows in a reply keeps the old tiers: 5 s is for tracked PRs', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  const blocked = { ...PR, author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', statusCheckRollup: null }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: blocked } } }))
  })
  const reply = (n: number) => ({ ...message('See [#1319](https://github.com/acme/pos-api/pull/1319).'), requestId: `req-${n}` })
  await $.ui.mount(reply(0))
  await clock.settle()
  await clock.settle()
  const start = asked
  // A render asks for its references each time it draws.
  let draws = 0
  const at = async (ms: number) => (await clock.advance(ms), await $.ui.mount(reply(++draws)), await clock.settle(), asked - start)
  expect(await at(5_000)).toBe(0)
  expect(await at(5_000)).toBe(1)
})

test('a GitHub quota below 1000 points drops your 5 s PR to 10 s with its backoff, and 5 s comes back when it recovers', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  let remaining = 999
  const blocked = { ...PR, author: { login: 'me' }, reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', statusCheckRollup: null }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    const resetAt = new Date(Date.now() + 3_600_000).toISOString()
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, rateLimit: { remaining, resetAt }, repository: { n1319: blocked } } }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await clock.settle()
  await clock.settle()
  const start = asked
  const at = async (ms: number) => (await clock.advance(ms), await clock.settle(), asked - start)
  expect(await at(5_000)).toBe(0)
  expect(await at(5_000)).toBe(1)
  // Nothing changed: the wait doubles to 20 s.
  expect(await at(10_000)).toBe(1)
  remaining = 4000
  expect(await at(10_000)).toBe(2)
  expect(await at(5_000)).toBe(3)
  expect(await at(5_000)).toBe(4)
})

test('a null with no NOT_FOUND is a failure that retries, not a number GitHub does not know', async ($, on) => {
  const clock = mock.clock(on)
  let first = true
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    const body = first
      ? { data: { viewer: { login: 'me' }, repository: { n1319: null } }, errors: [{ message: 'Something went wrong while executing your query. This may be the result of a timeout', path: ['repository', 'n1319', 'statusCheckRollup'] }] }
      : { data: { viewer: { login: 'me' }, repository: { n1319: PR } } }
    first = false
    return ok(JSON.stringify(body))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(await textOf(ui)).toContain('result of a timeout')
  await clock.advance(10_000)
  await clock.settle()
  expect(await ui.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })).toBeDefined()
})

test('a rate limit holds every request until GitHub\'s reset, and says when', async ($, on) => {
  const clock = mock.clock(on)
  let ghAsked = 0
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return ok('tok\n')
    ghAsked++
    return ok('{}')
  })
  let fetched = 0
  let limited = true
  const good = JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1320: { ...PR, number: 1320 } } } })
  on('http.fetch', () => {
    fetched++
    const reset = String(Math.floor(clock.now() / 1000) + 120)
    return limited
      ? { value: { status: 200, ok: true, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, text: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}' } }
      : { value: { status: 200, ok: true, headers: {}, text: good } }
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(fetched).toBe(1)
  expect(await textOf(ui)).toMatch(/GitHub rate limit: retrying at \d\d:\d\d/)
  // A new reference while parked: no request, through HTTP or gh, and the same message.
  const other = await $.ui.mount({ ...message('And [#1320](https://github.com/acme/pos-api/pull/1320).'), requestId: 'req-2' })
  await clock.settle()
  expect(await textOf(other)).toMatch(/GitHub rate limit: retrying at/)
  await clock.advance(100_000)
  await clock.settle()
  expect([fetched, ghAsked]).toEqual([1, 0])
  limited = false
  await clock.advance(30_000)
  await clock.settle()
  expect(fetched).toBe(2)
  expect(await ui.find({ type: 'Markdown', text: '[#1319](https://github.com/acme/pos-api/pull/1319)' })).toBeDefined()
})

test('an empty answer from GitHub says HTTP 200, not gh', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok('tok\n')))
  on('http.fetch', () => ({ value: { status: 200, ok: true, headers: {}, text: '' } }))
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(await textOf(ui)).toContain('GitHub sent no data (HTTP 200)')
})

test('a reference first seen during a rate limit is asked after the reset, also in a repo that never polls', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok('tok\n')))
  const queries: string[] = []
  on('http.fetch', ($, e) => {
    const q = String(e.init?.body)
    queries.push(q)
    if (q.includes('other')) {
      const reset = String(Math.floor(clock.now() / 1000) + 120)
      return { value: { status: 200, ok: true, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, text: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}' } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1307: MERGED, n1320: { ...PR, number: 1320, url: 'https://github.com/acme/pos-api/pull/1320' } } } }) } }
  })
  tracking(on, [])
  await $.ui.mount(bandEvent)
  // #1307 is merged: acme/pos-api's schedule never comes round again.
  await $.ui.mount(message('See [#1307](https://github.com/acme/pos-api/pull/1307).'))
  await clock.settle()
  await clock.settle()
  await $.ui.mount({ ...message('And other/lib#3.'), requestId: 'req-2' })
  await clock.settle()
  const ui = await $.ui.mount({ ...message('And [#1320](https://github.com/acme/pos-api/pull/1320).'), requestId: 'req-3' })
  await clock.settle()
  expect(queries).toHaveLength(2)
  expect(await textOf(ui)).toMatch(/GitHub rate limit: retrying at/)
  await clock.advance(130_000)
  // The next draw of a message that holds #1320 asks for it.
  const again = await $.ui.mount({ ...message('Still [#1320](https://github.com/acme/pos-api/pull/1320).'), requestId: 'req-4' })
  await clock.settle()
  await clock.settle()
  expect(queries.slice(2).some((q) => q.includes('n1320:'))).toBe(true)
  expect(await again.find({ type: 'Markdown', text: '[#1320](https://github.com/acme/pos-api/pull/1320)' })).toBeDefined()
})

test('a repo\'s turn asks a busy PR every 10 s and its settled neighbour every 5 min', async ($, on) => {
  const clock = mock.clock(on)
  const asked: string[] = []
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    const query = (JSON.parse(String(e.init?.stdin)) as { query: string }).query
    asked.push([1319, 1400].filter((n) => query.includes(`n${n}:`)).join(' '))
    // A new commit each time: the busy PR never looks unchanged, so its repo stays at 10 s.
    const busy = { ...PR, mergeStateStatus: 'UNKNOWN', updatedAt: new Date(clock.now()).toISOString() }
    const calm = { ...PR, number: 1400, url: 'https://github.com/acme/pos-api/pull/1400', reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', statusCheckRollup: null }
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: busy, n1400: calm } } }))
  })
  tracking(on, [1319, 1400])
  await $.ui.mount(bandEvent)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319) and [#1400](https://github.com/acme/pos-api/pull/1400).'))
  await clock.settle()
  await clock.settle()
  expect(asked).toEqual(['1319 1400'])
  for (let i = 0; i < 29; i++) await clock.advance(10_000), await clock.settle()
  expect(asked.slice(1)).toEqual(Array(29).fill('1319'))
  await clock.advance(10_000)
  await clock.settle()
  expect(asked.at(-1)).toBe('1319 1400')
})

test('a rate limit with a reset days ahead parks for an hour at most', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => (e.argv[1] === 'repo' ? ok('acme/pos-api\n') : ok('tok\n')))
  let fetched = 0
  on('http.fetch', () => {
    fetched++
    const reset = String(Math.floor(clock.now() / 1000) + 2 * 86_400)
    return fetched === 1
      ? { value: { status: 200, ok: true, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }, text: '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}' } }
      : { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }) } }
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  const ui = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(await textOf(ui)).toContain(`retrying at ${new Date(clock.now() + 3_600_000).toTimeString().slice(0, 5)}`)
  await clock.advance(3_600_000 - 20_000)
  await clock.settle()
  expect(fetched).toBe(1)
  await clock.advance(30_000)
  await clock.settle()
  expect(fetched).toBe(2)
})

test('a draw every few seconds does not send a settled PR before its own 5 minutes', async ($, on) => {
  const clock = mock.clock(on)
  const asked: string[] = []
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    const query = (JSON.parse(String(e.init?.stdin)) as { query: string }).query
    asked.push([1319, 1400].filter((n) => query.includes(`n${n}:`)).join(' '))
    const busy = { ...PR, mergeStateStatus: 'UNKNOWN', updatedAt: new Date(clock.now()).toISOString() }
    const calm = { ...PR, number: 1400, url: 'https://github.com/acme/pos-api/pull/1400', reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', statusCheckRollup: null }
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: busy, n1400: calm } } }))
  })
  // Nothing tracked: the draws below drive every ask.
  tracking(on, [])
  await $.ui.mount(bandEvent)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319) and [#1400](https://github.com/acme/pos-api/pull/1400).'))
  await clock.settle()
  await clock.settle()
  for (let i = 0; i < 58; i++) {
    await clock.advance(5_000)
    await $.ui.mount({ ...message('See [#1319](https://github.com/acme/pos-api/pull/1319) and [#1400](https://github.com/acme/pos-api/pull/1400).'), requestId: `req-${i}` })
    await clock.settle()
  }
  expect(asked[0]).toBe('1319 1400')
  expect(asked.length).toBeGreaterThan(10)
  expect(asked.slice(1).filter((q) => q.includes('1400'))).toEqual([])
})

test('a number that never got an answer and keeps failing backs off with its repo', async ($, on) => {
  const clock = mock.clock(on)
  let asked = 0
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return failed('not logged in')
    asked++
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: null } }, errors: [{ message: 'timeout', path: ['repository', 'n1319', 'statusCheckRollup'] }] }))
  })
  tracking(on, [1319])
  await $.ui.mount(bandEvent)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  // 10 s, then 20 s, then 40 s: asked at 10 and 30 s within the first minute, not every 10 s.
  for (let i = 0; i < 6; i++) {
    await clock.advance(10_000)
    await $.ui.mount({ ...message('See [#1319](https://github.com/acme/pos-api/pull/1319).'), requestId: `req-${i}` })
    await clock.settle()
  }
  expect(asked).toBe(3)
})

const fails = (exitCode: number, stderr: string, stdout = '') => ({ value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false } })
const SETUP = ["pullywog can't read GitHub yet.", 'Picked up within 5 minutes, no restart.']
// What a mounted drawing shows as plain text, in order.
const textsOf = async (ui: { findAll: (q: { type: string }) => Promise<{ text: string; props: Record<string, unknown> }[]> }) => (await ui.findAll({ type: 'Text' }))

test('without gh: a gray ? on every reference, the install card, checked again after 5 minutes', async ($, on) => {
  const clock = mock.clock(on)
  let installed = false
  const runs: string[][] = []
  on('process.run', ($, e) => {
    runs.push([...e.argv])
    if (!installed) return fails(-1, 'spawn gh ENOENT')
    // The folder is no git repo, so the list stays the folder's.
    if (e.argv[1] === 'repo') return fails(1, 'no git remotes found\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1250: ISSUE } } }))
  })
  // gh cannot name the folder's repo, so the list is the folder's.
  on('session.cwd', () => ({ value: '/work/shop' }))
  const store: Record<string, unknown> = { 'tracked.dir./work/shop': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1250 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  const reply = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319) and other/lib#3.'))
  await clock.settle()
  await clock.settle()
  const said = (await textsOf(reply)).map((t) => String(t.text))
  // Both the bare reference and the one in another repo: gh is missing for every repo.
  expect(said.filter((t) => t === '? ')).toHaveLength(2)
  expect((await textsOf(reply)).find((t) => String(t.text) === '? ')?.props.color).toBe('ansi256(8)')
  for (const line of [...SETUP, '1. Install gh: ', 'https://cli.github.com', '2. Run: ']) expect(said.join('|')).toContain(line)
  const login = (await textsOf(reply)).filter((t) => /gh|auth|login/.test(String(t.text)) && t.props.color === 'suggestion').map((t) => String(t.text)).join('')
  expect(login.replace(/\s/g, '')).toBe('ghauthlogin'.repeat(2))
  expect((await textsOf(reply)).find((t) => String(t.text) === 'https://cli.github.com')?.props.color).toBe('ansi256(4)')
  // The tracked chip too.
  const chip = await band.find({ key: 'pullywog-select-acme/pos-api#1250' })
  expect(chip!.children.map(shown).join('')).toContain('? #1250')
  // Polls slow down to 5 minutes: nothing in the next 4 minutes.
  const before = runs.length
  await clock.advance(240_000)
  await clock.settle()
  expect(runs.length).toBe(before)
  // Installed and signed in: the next check, within 5 minutes, brings the dots back without a restart.
  installed = true
  await clock.advance(70_000)
  await clock.settle()
  await clock.settle()
  expect((await band.find({ key: 'pullywog-select-acme/pos-api#1250' }))!.children.map(shown).join('')).toContain('⬤ #1250')
})

test('signed out: the sign-in card; an unreadable repo: its own card, other repos keep working', async ($, on) => {
  const clock = mock.clock(on)
  let signedIn = false
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return signedIn ? fails(1, 'no git remotes found\n') : fails(4, 'To get started with GitHub CLI, please run:  gh auth login\n')
    if (e.argv[1] === 'auth') return signedIn ? ok('tok\n') : fails(1, 'no oauth token found for github.com\n')
    // Signed in later: the token read at the start found none, so queries go through gh until it is read again.
    if (signedIn) return ok(String(e.init?.stdin).includes('secret')
      ? '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"],"message":"Could not resolve to a Repository with the name \'acme/secret\'."}]}'
      : JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } }))
    return fails(4, 'To get started with GitHub CLI, please run:  gh auth login\n')
  })
  let direct = 0
  on('http.fetch', ($, e) => {
    direct++
    const body = String(e.init?.body)
    const text = body.includes('"secret\\"') || body.includes('secret')
      ? '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND","path":["repository"],"message":"Could not resolve to a Repository with the name \'acme/secret\'."}]}'
      : JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR } } })
    return { value: { status: 200, ok: true, headers: {}, text } }
  })
  on('session.cwd', () => ({ value: '/work/shop' }))
  const store: Record<string, unknown> = { 'tracked.dir./work/shop': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1319 }, { repo: 'acme/secret', number: 5 }] } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  const band = await $.ui.mount({
    plugin: 'pullywog', component: 'AbovePrompt', requestId: 'AbovePrompt', surface: 'terminal',
    viewport: { columns: 120, rows: 40 },
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 20, bodyColumns: 115 },
  } as never)
  const reply = await $.ui.mount(message('See acme/pos-api#1319 and acme/secret#5.'))
  await clock.settle()
  await clock.settle()
  let said = (await textsOf(reply)).map((t) => String(t.text))
  expect(said.filter((t) => t === '? ')).toHaveLength(2)
  expect(said.join('|')).toContain(SETUP[0])
  expect(said.join('|')).toContain('Run: ')
  expect(said.join('|')).not.toContain('1. Install gh: ')
  // Signed in now: acme/pos-api works, acme/secret alone keeps a ? with its own card.
  signedIn = true
  await clock.advance(320_000)
  await clock.settle()
  await clock.settle()
  const chipText = async (key: string) => (await band.find({ key }))!.children.map(shown).join('')
  expect(await chipText('pullywog-select-acme/pos-api#1319')).toContain('⬤ #1319')
  expect(await chipText('pullywog-select-acme/secret#5')).toContain('? #5')
  // gh answered while the token waited; 5 minutes after the failed read it is read again and
  // the direct path takes over, still without a restart.
  const viaHttp = direct
  await clock.advance(310_000)
  await clock.settle()
  await clock.settle()
  expect(direct).toBeGreaterThan(viaHttp)
  expect(await chipText('pullywog-select-acme/pos-api#1319')).toContain('⬤ #1319')
  const again = await $.ui.mount({ ...message('See acme/pos-api#1319 and acme/secret#5.'), requestId: 'msg-2' } as never)
  await clock.settle()
  said = (await textsOf(again)).map((t) => String(t.text))
  expect(said.filter((t) => t === '? ')).toHaveLength(1)
  expect(said).toContain('⬤ ')
  expect(said.join('|')).toContain('gh cannot read acme/secret.')
  expect(said.join('|')).toContain('Check that your account can see it, or run')
  expect(said.join('|')).toContain(' if the org needs SSO.')
  expect(said.join('|')).not.toContain(SETUP[0])
})

// The help as the transcript shows it: colors dropped.
const bare = (s: string | undefined) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '')
const storeIn = (on: Parameters<typeof mock.clock>[0], store: Record<string, unknown> = {}) => {
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => ((store[e.key] = e.value), { value: undefined }) as never)
  on('store.delete', ($, e) => (delete store[e.key], { value: undefined }) as never)
  on('store.keys', () => ({ value: Object.keys(store) }) as never)
  return store
}

test('/pullywog track takes #N, owner/repo#N and a GitHub URL; bare, it lists the session\'s references; untrack stops', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1307: MERGED, n1250: ISSUE, n3: { ...ISSUE, number: 3, url: 'https://github.com/other/lib/issues/3' } } } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  const store = storeIn(on)
  const run = async (command: string, args = '') => {
    const out = await $.command.run({ command: 'pullywog', args: `${command} ${args}` } as never)
    // The answer is for the person: the model never reads it.
    expect(out.isTextDisplayOnly).toBe(true)
    return bare(out.text)
  }

  expect(await run('track')).toBe('no PR references in this session yet: /pullywog track #1234')
  expect(await run('track', 'soon')).toBe('soon is no PR reference')
  expect(await run('track', '#0')).toBe('#0 is no PR reference')

  const reply = await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319), then other/lib#3.'))
  await clock.settle()
  await clock.settle()
  // Newest first: the last reference of the reply leads, with its title once GitHub answered.
  expect((await run('track')).split('\n')).toEqual(['newest first, /pullywog track one:', '  other/lib#3  Till says what is missing', '  acme/pos-api#1319  fix: round VAT per line'])
  // A later reply leads; an older one drawn again keeps its place, as in Pi's reply order.
  await $.ui.mount({ ...message('Then [#1307](https://github.com/acme/pos-api/pull/1307).'), requestId: 'msg-2' })
  await clock.settle()
  await reply.unmount()
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319), then other/lib#3.'))
  await clock.settle()
  expect((await run('track')).split('\n').slice(1).map((l) => l.trim().split(' ')[0])).toEqual(['acme/pos-api#1307', 'other/lib#3', 'acme/pos-api#1319'])

  expect(await run('track', '#1319')).toBe('tracking acme/pos-api#1319')
  expect(await run('track', 'other/lib#3')).toBe('tracking other/lib#3')
  expect(await run('track', 'https://github.com/acme/pos-api/pull/1307')).toBe('tracking acme/pos-api#1307')
  // Twice is once.
  expect(await run('track', '1319')).toBe('tracking acme/pos-api#1319')
  await clock.settle()
  const items = () => ((store['tracked.repo.acme/pos-api'] as { items: { repo: string; number: number }[] } | undefined)?.items ?? []).map((t) => `${t.repo}#${t.number}`)
  expect(items()).toEqual(['acme/pos-api#1319', 'other/lib#3', 'acme/pos-api#1307'])

  expect(await run('untrack', '#1319')).toBe('stopped tracking acme/pos-api#1319')
  expect(await run('untrack', 'nothing')).toBe('/pullywog untrack owner/repo#1234')
  await clock.settle()
  expect(items()).toEqual(['other/lib#3', 'acme/pos-api#1307'])
})

test('one /pullywog command, with its subcommands in the argument hint', async ($, on) => {
  const specs: { name: string; argumentHint?: string; description: string }[] = []
  on('command.register', ($, e) => (specs.push(e as never), { value: { command: (e as { name: string }).name } }) as never)
  on('session.start', ($, e) => e as never)
  await $.session.start({ source: 'startup', cwd: '/work/pos-api' } as never)
  expect(specs.map((c) => c.name)).toEqual(['pullywog'])
  expect(specs[0]!.argumentHint).toBe('help | track [#1234] | untrack #1234')
})

test('/pullywog help is the help; an unknown subcommand gives one line of usage', async ($, on) => {
  on('process.run', () => fails(-1, 'spawn gh ENOENT'))
  on('session.cwd', () => ({ value: '/work/shop' }))
  storeIn(on)
  const help = bare((await $.command.run({ command: 'pullywog', args: 'help' } as never)).text)
  expect(help).toBe(bare((await $.command.run({ command: 'pullywog' } as never)).text))
  expect(help).toContain('track       click a reference, or /pullywog track #1234 · untrack #1234')
  expect(bare((await $.command.run({ command: 'pullywog', args: 'trak #1' } as never)).text)).toBe('unknown: trak · /pullywog help | track [#1234] | untrack #1234')
})

test('/pullywog: the help within 75 columns, and the github line in each state', async ($, on) => {
  const clock = mock.clock(on)
  let mode: 'not-yet' | 'signed-out' | 'ok' = 'not-yet'
  on('process.run', ($, e) => {
    if (mode === 'signed-out') return fails(4, 'To get started with GitHub CLI, please run:  gh auth login\n')
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n3: { ...ISSUE, number: 3 } } } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  const help = async () => bare((await $.command.run({ command: 'pullywog' } as never)).text).split('\n')

  const first = await help()
  expect(first[0]).toMatch(/^(\d+\.\d+\.\d+ · )?GitHub PRs in the transcript$/)
  expect(first.at(-1)).toBe('github      not checked yet')
  for (const line of first) expect([...line].length).toBeLessThanOrEqual(75)
  expect(first).toContain('band        ctrl+x tab: focus · ↑ ↓ pick · esc back')
  expect(first).toContain('fold        [-] above the band, or ctrl+x ctrl+a')
  // The dots in their states' colors, as the transcript draws them.
  const out = await $.command.run({ command: 'pullywog' } as never)
  expect(out.isTextDisplayOnly).toBe(true)
  expect(String(out.text)).toContain('\x1b[32m⬤\x1b[39m open · \x1b[90m⬤\x1b[39m draft · \x1b[35m⬤\x1b[39m merged · \x1b[31m⬤\x1b[39m closed')
  expect(first).toContain('            x failed (× in the band) · ? gh not set up')

  mode = 'ok'
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319) and other/lib#3.'))
  await clock.settle()
  await clock.settle()
  // The next check counts the band's repos, which its timer asks on its own.
  await $.command.run({ command: 'pullywog', args: 'track #1319' } as never)
  await clock.settle()
  expect((await help()).at(-1)).toMatch(/^github {6}signed in · 2 repos · next check in \d+ s$/)

  mode = 'signed-out'
  await clock.advance(400_000)
  await $.ui.mount({ ...message('Also [#77](https://github.com/acme/pos-api/pull/77).'), requestId: 'msg-2' })
  await clock.settle()
  await clock.settle()
  expect((await help()).at(-1)).toBe('github      signed out: run gh auth login')
})

test('/pullywog says when gh is missing', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', () => fails(-1, 'spawn gh ENOENT'))
  on('session.cwd', () => ({ value: '/work/shop' }))
  storeIn(on)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(bare((await $.command.run({ command: 'pullywog' } as never)).text).split('\n').at(-1)).toBe('github      gh not installed: https://cli.github.com, then gh auth login')
})

test('/pullywog says when GitHub\'s rate limit holds the checks', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return { value: { exitCode: 1, stdout: '', stderr: 'gh: API rate limit exceeded for user (HTTP 403)', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(bare((await $.command.run({ command: 'pullywog' } as never)).text).split('\n').at(-1)).toMatch(/^github {6}rate limited: retrying at \d\d:\d\d$/)
})

test('/pullywog prints no color codes where the terminal takes none (NO_COLOR)', async ($, on) => {
  on('process.run', () => fails(-1, 'spawn gh ENOENT'))
  on('session.cwd', () => ({ value: '/work/shop' }))
  storeIn(on)
  const out = await $.command.run({ command: 'pullywog', presentation: { isColorless: true } } as never)
  expect(String(out.text)).not.toContain('\x1b[')
  expect(String(out.text)).toContain('⬤ open · ⬤ draft')
})

test('/pullywog: checks failing for another reason than access say so; an overdue check names no time', async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return fails(1, 'HTTP 502')
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  await $.ui.mount(message('See [#1319](https://github.com/acme/pos-api/pull/1319).'))
  await clock.settle()
  await clock.settle()
  expect(bare((await $.command.run({ command: 'pullywog' } as never)).text).split('\n').at(-1)).toMatch(/^github {6}no answer from GitHub yet: .*HTTP 502/)
})

test('/pullywog track and untrack change the saved list with the band off too', { options: { trackedBand: false } }, async ($, on) => {
  const clock = mock.clock(on)
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: { n1319: PR, n1307: MERGED } } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  const store = storeIn(on, { 'tracked.repo.acme/pos-api': { at: Date.now(), items: [{ repo: 'acme/pos-api', number: 1307 }] } })
  const items = () => ((store['tracked.repo.acme/pos-api'] as { items: { repo: string; number: number }[] }).items).map((t) => t.number)
  expect(bare((await $.command.run({ command: 'pullywog', args: 'untrack #1307' } as never)).text)).toBe('stopped tracking acme/pos-api#1307')
  await clock.settle()
  expect(items()).toEqual([])
  expect(bare((await $.command.run({ command: 'pullywog', args: 'track #1319' } as never)).text)).toBe('tracking acme/pos-api#1319')
  await clock.settle()
  expect(items()).toEqual([1319])
})

test('a bare /pullywog track lists the 20 newest references, each cut to 75 columns', async ($, on) => {
  const clock = mock.clock(on)
  const long = { ...PR, title: 'a title far longer than any line of the help should ever let it run, on and on' }
  on('process.run', ($, e) => {
    if (e.argv[1] === 'repo') return ok('acme/pos-api\n')
    if (e.argv[1] === 'auth') return fails(1, 'no oauth token found for github.com\n')
    return ok(JSON.stringify({ data: { viewer: { login: 'me' }, repository: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`n${i + 1}`, { ...long, number: i + 1 }])) } }))
  })
  on('session.cwd', () => ({ value: '/work/pos-api' }))
  storeIn(on)
  await $.ui.mount(message(Array.from({ length: 25 }, (_, i) => `acme/pos-api#${i + 1}`).join(', ')))
  await clock.settle()
  await clock.settle()
  const lines = bare((await $.command.run({ command: 'pullywog', args: 'track' } as never)).text).split('\n').slice(1)
  expect(lines).toHaveLength(20)
  expect(lines[0]!.trim().startsWith('acme/pos-api#25 ')).toBe(true)
  for (const line of lines) expect([...line].length).toBeLessThanOrEqual(75)
  expect(lines[0]!.endsWith('…')).toBe(true)
})
