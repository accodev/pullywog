import type { EngineInterface, Register, RenderElement } from 'claude-code'

type Checks = { ok: number; failed: number; pending: number; total: number }
type Item = {
  kind: 'pr' | 'issue'
  number: number
  repo: string
  title: string
  url: string
  // PR: OPEN | MERGED | CLOSED | DRAFT. Issue: OPEN | COMPLETED | NOT_PLANNED.
  state: string
  author: string
  // `opened 2 days ago`, `merged 3 hours ago`...
  when: string
  // When it was opened, ISO, and for a PR its head and base branch.
  created?: string
  // GitHub's updatedAt: a push, a review or a comment changes it.
  updated?: string
  head?: string
  base?: string
  additions?: number
  deletions?: number
  changedFiles?: number
  review?: string
  // GitHub's mergeStateStatus (CLEAN, UNSTABLE, BLOCKED...).
  mergeState?: string
  checks?: Checks
  // The failing checks, each with the page of its run.
  failing?: { name: string; url?: string }[]
  approvedBy?: string[]
  changesBy?: string[]
  // The users whose review is asked for and not given yet.
  requested?: string[]
  threads?: { path: string; line: number | null }[]
  files?: { path: string; additions: number; deletions: number }[]
  comments?: number
}
// `missing`: GitHub has no PR or issue with that number, so the text was no reference after all.
// `access`: GitHub could not be read at all (no gh, not signed in) or not this repo. The entry
// keeps its last answer, but draws a gray ? and the setup card in its place.
type Entry = { item?: Item; error?: string; missing?: boolean; access?: Access; at: number; loading: boolean }
type Ref = { repo: string | null; number: number; label: string }

// A failed fetch tries again sooner than a good one: GitHub's 5xx pages pass in seconds.
const ERROR_TTL_MS = 10_000
// Checks, mergeability and review requests change within seconds of a push; a settled PR can wait
// minutes. Each fetch costs a request against the user's rate limit.
const FAST_MS = 10_000
const SLOW_MS = 300_000
// How long an answer holds. A merged PR stays merged, and a number GitHub does not know stays unknown.
function entryDelay(e: Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined): number {
  if (!e) return 0
  // Installing gh, signing in or getting SSO access takes minutes: asking every 10 s would only spend CPU.
  if (e.access) return SLOW_MS
  if (e.error) return ERROR_TTL_MS
  if (e.missing) return Infinity
  const i = e.item
  if (!i) return 0
  if (i.kind === 'pr' && i.state === 'MERGED') return Infinity
  const open = i.kind === 'pr' && (i.state === 'OPEN' || i.state === 'DRAFT')
  // GitHub answers UNKNOWN while it works out mergeability; null means it has no answer to give.
  if (open && (!!i.checks?.pending || i.mergeState === 'UNKNOWN' || i.review === 'REVIEW_REQUIRED')) return FAST_MS
  return SLOW_MS
}
// One query asks for the whole repo, so the repo goes as often as its busiest PR needs.
const pollDelay = (entries: (Entry | undefined)[]) => Math.min(Infinity, ...entries.map((e) => entryDelay(e)))

// When a repo was last asked and how long it waits. A PR waiting days for a review, an EXPECTED
// status or a WAITING check run looks busy for days: each answer that changes nothing doubles the
// wait, so such a repo drifts to the settled rate, and the first change brings it back to 10 s.
type Sched = { at: number; delay: number; print: string; errors: number }
const printOne = (e: Entry | undefined) => {
  const i = e?.item
  if (!i) return e?.missing ? 'missing' : '?'
  return [i.number, i.state, i.checks?.ok, i.checks?.failed, i.checks?.pending, i.checks?.total, i.mergeState, i.review, i.updated].join(':')
}
// A failed answer backs off too: 10 s, 20 s, 40 s... up to the settled rate.
function nextSched(prev: Sched | undefined, entries: Entry[], failed: boolean, at: number): Sched {
  if (failed) {
    const errors = (prev?.errors ?? 0) + 1
    return { at, delay: Math.min(ERROR_TTL_MS * 2 ** (errors - 1), SLOW_MS), print: prev?.print ?? '', errors }
  }
  const base = pollDelay(entries)
  const print = entries.map(printOne).join(' ')
  const same = base === FAST_MS && !!prev && !prev.errors && prev.print === print
  return { at, delay: same ? Math.min(prev.delay * 2, SLOW_MS) : base, print, errors: 0 }
}
const isDue = (s: Sched | undefined, now: number) => !s || now - s.at >= s.delay
// The numbers one ask of a reference sends. A known answer waits for its repo's turn, then the
// repo goes in one query: the number asked for and each live one whose own answer has aged, so a
// busy PR does not drag its settled neighbours along every 10 s.
// An entry with no answer that is not a failure (one first seen during a rate limit, or one gh
// cannot read yet) waits only on itself: its repo's schedule may never come round, as a merged PR
// makes it Infinity. A failure keeps its repo's backoff, or a timeout would be asked every 10 s.
const waiting = (e: Entry, s: Sched | undefined) => !e.item && !e.missing && !s?.errors
function toAsk(entries: [number, Entry][], number: number, force: boolean, s: Sched | undefined, at: number): number[] {
  const hit = entries.find(([n]) => n === number)?.[1]
  if (hit?.loading) return []
  if (!hit || force) return [number]
  if (waiting(hit, s) ? at - hit.at < entryDelay(hit) : entryDelay(hit) === Infinity || !isDue(s, at)) return []
  // A render asks for its numbers every second: a known one still goes only when its own delay has passed.
  return entries.filter(([, e]) => !e.loading && entryDelay(e) < Infinity && at - e.at >= entryDelay(e)).map(([n]) => n)
}
// Each repo's schedule, by its lower-cased name: every draw of the transcript obeys it.
const sched = new Map<string, Sched>()
// The cached answers of one repo, by number.
function repoEntries(repo: string): [number, Entry][] {
  const prefix = `${repo.toLowerCase()}#`
  return [...cache].filter(([k]) => k.startsWith(prefix)).map(([k, e]): [number, Entry] => [Number(k.slice(prefix.length)), e]).sort((a, b) => a[0] - b[0])
}
// How far $.clock runs from Date.now: about 0 in a session, far in a test's mock clock. The
// schedule, the cache's ages and the rate limit all read now(), so they share one clock.
let clockOffset = 0
// The clock's reading at the last sync, and Date.now then. Within a second of a sync now() reads
// that instant: a query's answer then dates from the tick that sent it, not a few real milliseconds
// later, so a delay that ends on a later tick is due on it every time and not only when the
// milliseconds happen to fall short.
let syncedClock = 0
let syncedReal = -Infinity
const now = () => {
  const real = Date.now()
  const d = real - syncedReal
  // d < 0: the wall clock stepped back since the sync.
  return d >= 0 && d < 1000 ? syncedClock : real + clockOffset
}
const syncClock = async ($: EngineInterface) => {
  try {
    const clock = await $.clock.now()
    syncedReal = Date.now()
    syncedClock = clock
    clockOffset = clock - syncedReal
  } catch {}
}

// On a GitHub 5xx, gh prints the HTML error page on stdout and `HTTP 502` on stderr: name the
// failure from stderr and never show the page or the JSON parser's complaint about it.
function readGh<T>(stdout: string, stderr: string, code: number): { body: T } | { error: string } {
  try {
    return { body: JSON.parse(stdout || '{}') as T }
  } catch {
    return { error: `GitHub sent no data (${stderr.trim().split('\n')[0] || `gh exited ${code}`})` }
  }
}
const BATCH = 40
// `owner/repo#1234` or a GitHub pull or issue URL; a `#` after a word character, `[`, `#` or `/` is a heading, an anchor or a link label.
// The pattern also matches a bare `#1234`, which only a PR title and /pullywog take: in a reply it is as
// often a forum post, a step or another project's number as a PR of this folder's repo.
const REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)|(?<![\w[#/])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g
// The PR or issue a GitHub URL names, for a markdown link's target.
const GITHUB_ITEM = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)(?:[/?#].*)?$/
const C = { open: 'ansi256(2)', merged: 'ansi256(5)', closed: 'ansi256(1)', draft: 'ansi256(8)', warn: 'ansi256(3)', link: 'ansi256(4)', dim: 'ansi256(8)', code: 'ansi256(6)' }
const STATE_COLOR: Record<string, string> = { OPEN: C.open, DRAFT: C.draft, MERGED: C.merged, CLOSED: C.closed, COMPLETED: C.merged, NOT_PLANNED: C.draft }
const STATE_WORD: Record<string, string> = { OPEN: 'Open', DRAFT: 'Draft', MERGED: 'Merged', CLOSED: 'Closed', COMPLETED: 'Closed', NOT_PLANNED: 'Not planned' }
const REVIEW_WORD: Record<string, string> = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'review required' }
const DOT = '⬤'
const CARD_WIDTH = 66
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// `Nov 18`, as GitHub dates a card; the year only when it is not this one.
const day = (iso?: string) => {
  if (!iso) return ''
  const d = new Date(iso)
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? '' : `, ${d.getUTCFullYear()}`
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year}`
}

const cache = new Map<string, Entry>()
// The session folder's GitHub repo: undefined until asked, null when it has none.
let cwdRepo: string | null | undefined
const queue = new Map<string, Set<number>>()
let flushQueued = false
// The signed-in GitHub user: their own reviews read "you", as in the mockup.
let viewer = ''

const keyFor = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`
const repoOf = (r: Ref) => r.repo ?? cwdRepo
const entryOf = (r: Ref) => {
  const repo = repoOf(r)
  return withAccess(repo ? cache.get(keyFor(repo, r.number)) : undefined)
}

// ---------- Access ----------

// Why GitHub cannot be read. no-gh and signed-out hold for every repo; no-repo for one.
type Access = 'no-gh' | 'signed-out' | 'no-repo'
const globalAccess = (a: Access | undefined): a is 'no-gh' | 'signed-out' => a === 'no-gh' || a === 'signed-out'
// No gh, or not signed in: every reference draws the setup card until a query gets through.
let access: 'no-gh' | 'signed-out' | undefined
// When asking for the folder's repo last failed for that reason: it is asked again after SLOW_MS.
let repoFailedAt = 0
function withAccess(e: Entry | undefined): Entry | undefined {
  return access ? { at: 0, loading: false, ...e, access } : e
}
function setAccess($: EngineInterface, a: typeof access) {
  if (a === access) return
  access = a
  if (!a) {
    // A bare #123 needs the folder's repo, which gh could not name before.
    if (cwdRepo === null && repoFailedAt) { cwdRepo = undefined; cwdRepoAsking = null; repoFailedAt = 0 }
    // Other repos failed for the same reason: they are due again now, not in 5 minutes.
    for (const [k, e] of cache) {
      if (!globalAccess(e.access)) continue
      cache.set(k, { ...e, access: undefined })
      sched.delete(k.slice(0, k.lastIndexOf('#')))
    }
  }
  $.ui.invalidate('ui.render')
}

// What a gh run, or a direct answer in gh's shape, says about access. Observed with gh 2.x:
// - gh missing: the spawn fails with ENOENT; a shell says `command not found`, 127.
// - signed out: `gh auth token` exits 1 with `no oauth token found for github.com`; `gh api` exits 4
//   with `To get started with GitHub CLI, please run:  gh auth login`.
// - repo unreadable: GraphQL `NOT_FOUND` on `repository` itself (a number inside it is only missing),
//   or an error naming SAML or SSO enforcement.
function classifyAccess(out: { stdout: string; stderr: string; exitCode: number }): Access | undefined {
  if (out.exitCode !== 0) {
    if (out.exitCode === 127 || /ENOENT|command not found|is not recognized as|No such file or directory/i.test(out.stderr)) return 'no-gh'
    if (out.exitCode === 4 || /gh auth login|no oauth token/i.test(out.stderr)) return 'signed-out'
  }
  try {
    const body = JSON.parse(out.stdout || '{}') as { errors?: { type?: string; path?: unknown[]; message?: string }[] }
    for (const e of body.errors ?? []) {
      if (e.type === 'NOT_FOUND' && e.path?.length === 1 && e.path[0] === 'repository') return 'no-repo'
      if (/SAML|\bSSO\b/.test(e.message ?? '')) return 'no-repo'
    }
  } catch {}
  return undefined
}

// The setup card, the same words in both agents. `accent` marks what to type.
type CardRun = { text: string; tone?: 'link' | 'accent'; href?: string }
function accessLines(a: Access, repo: string): CardRun[][] {
  const later = [{ text: 'Picked up within 5 minutes, no restart.' }]
  if (a === 'no-gh') return [
    [{ text: "pullywog can't read GitHub yet." }],
    [{ text: '1. Install gh: ' }, { text: 'https://cli.github.com', tone: 'link', href: 'https://cli.github.com' }],
    [{ text: '2. Run: ' }, { text: 'gh auth login', tone: 'accent' }],
    later,
  ]
  if (a === 'signed-out') return [[{ text: "pullywog can't read GitHub yet." }], [{ text: 'Run: ' }, { text: 'gh auth login', tone: 'accent' }], later]
  return [
    [{ text: `gh cannot read ${repo}.` }],
    [{ text: 'Check that your account can see it, or run' }],
    [{ text: 'gh auth refresh', tone: 'accent' }, { text: ' if the org needs SSO.' }],
  ]
}

// ---------- Finding references ----------

const maskCode = (text: string) => text.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => ' '.repeat(m.length))

type Piece = { text: string } | { ref: Ref }

// Splits inline text into plain runs and references; code spans keep their `#123` as written.
// `bare`: also a `#1234` that names no repo, for a PR title or what the user typed to /pullywog.
function pieces(text: string, bare = false): Piece[] {
  const out: Piece[] = []
  let at = 0
  for (const m of maskCode(text).matchAll(REF)) {
    if (m[1] === undefined && m[3] === undefined && !bare) continue
    if (m.index! > at) out.push({ text: text.slice(at, m.index) })
    const isUrl = m[1] !== undefined
    const number = Number(m[2] ?? m[4])
    const repo = m[1] ?? m[3] ?? null
    out.push({ ref: { repo, number, label: isUrl || repo ? `${repo}#${number}` : `#${number}` } })
    at = m.index! + m[0].length
  }
  if (at < text.length) out.push({ text: text.slice(at) })
  return out
}

const refsIn = (text: string, bare = false) => pieces(text, bare).flatMap((p) => ('ref' in p ? [p.ref] : []))

// ---------- Blocks ----------

type Block =
  | { kind: 'markdown'; text: string }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'list'; items: { indent: number; marker: string; text: string }[] }
  | { kind: 'heading'; level: number; text: string }
  // `source`: the table as Claude wrote it, for Claude Code to draw when it holds no reference.
  | { kind: 'table'; header: string[]; rows: string[][]; source: string }

const isTableRow = (line: string) => /^\s*\|.*\|\s*$/.test(line)
const isRule = (line: string) => /^\s*\|[\s:|-]+\|\s*$/.test(line)
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/

function cells(line: string) {
  const out: string[] = []
  let start = line.indexOf('|') + 1
  for (let i = start; i < line.length; i++) {
    if (line[i] === '|' && line[i - 1] !== '\\') {
      out.push(line.slice(start, i).trim())
      start = i + 1
    }
  }
  return out
}

// Paragraphs, lists, headings and tables, the blocks a reference can sit in; anything else stays Claude Code's Markdown.
function blocks(text: string): Block[] {
  const lines = text.split('\n')
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) { i++; continue }
    if (/^\s*```/.test(line)) {
      const start = i++
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) i++
      out.push({ kind: 'markdown', text: lines.slice(start, ++i).join('\n') })
      continue
    }
    if (isTableRow(line) && i + 1 < lines.length && isRule(lines[i + 1]!)) {
      const header = cells(line)
      const rows: string[][] = []
      const start = i
      i += 2
      while (i < lines.length && isTableRow(lines[i]!)) rows.push(cells(lines[i++]!))
      out.push({ kind: 'table', header, rows, source: lines.slice(start, i).join('\n') })
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) { out.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! }); i++; continue }
    if (LIST.test(line)) {
      const items: { indent: number; marker: string; text: string }[] = []
      while (i < lines.length && lines[i]!.trim()) {
        const m = LIST.exec(lines[i]!)
        if (m) items.push({ indent: m[1]!.length, marker: m[2]!, text: m[3]! })
        else if (items.length) items[items.length - 1]!.text += ' ' + lines[i]!.trim()
        i++
      }
      out.push({ kind: 'list', items })
      continue
    }
    const para: string[] = []
    while (i < lines.length && lines[i]!.trim() && !/^\s*```/.test(lines[i]!) && !LIST.test(lines[i]!) && !/^#{1,6}\s/.test(lines[i]!) && !isTableRow(lines[i]!)) para.push(lines[i++]!)
    if (para.length) out.push({ kind: 'paragraph', lines: para })
    else out.push({ kind: 'markdown', text: lines[i++]! })
  }
  return out
}

const blockText = (b: Block): string =>
  b.kind === 'markdown' ? b.text
    : b.kind === 'paragraph' ? b.lines.join('\n')
      : b.kind === 'heading' ? `${'#'.repeat(b.level)} ${b.text}`
        : b.kind === 'list' ? b.items.map((it) => `${' '.repeat(it.indent)}${it.marker} ${it.text}`).join('\n')
          : b.source

function blockRefs(b: Block): Ref[] {
  if (b.kind === 'markdown') return []
  if (b.kind !== 'table') return refsIn(blockText(b))
  return b.rows.flatMap((row) => row.flatMap((cell) => refsIn(cell)))
}

// ---------- Loading from GitHub ----------

let cwdRepoAsking: Promise<string | null> | null = null
// The folder cwdRepo answers for.
let cwdRepoDir: string | undefined

function askCwdRepo($: EngineInterface) {
  void cwdRepoNow($)
}

// The session folder's GitHub repo, asked of gh once per folder. /cd, a worktree or the host can
// move a session to another folder, and with it to another repo.
async function cwdRepoNow($: EngineInterface): Promise<string | null> {
  // No folder to read (a host without it): gh runs in the session's own, as before.
  const dir = await $.session.cwd().catch(() => '')
  if (dir === cwdRepoDir && cwdRepo === null && access && now() - repoFailedAt >= SLOW_MS) cwdRepoAsking = null
  else if (dir === cwdRepoDir && cwdRepo !== undefined) return cwdRepo
  if (dir === cwdRepoDir && cwdRepoAsking) return cwdRepoAsking
  cwdRepoDir = dir
  cwdRepo = undefined
  const asking = $.process.run(['gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { ...(dir ? { cwd: dir } : {}), timeoutMs: 15_000 })
    .then((out) => {
      const a = classifyAccess({ stdout: out.stdout, stderr: out.stderr, exitCode: out.exitCode ?? -1 })
      if (globalAccess(a)) { repoFailedAt = now(); setAccess($, a) }
      return out.exitCode === 0 && out.stdout.trim() ? out.stdout.trim() : null
    })
    .catch((err) => {
      const a = classifyAccess({ stdout: '', stderr: String(err), exitCode: -1 })
      if (globalAccess(a)) { repoFailedAt = now(); setAccess($, a) }
      return null
    })
    .then((repo) => {
      if (cwdRepoDir === dir) cwdRepo = repo
      $.ui.invalidate('ui.render')
      return repo
    })
  cwdRepoAsking = asking
  return asking
}

function want($: EngineInterface, ref: Ref, force = false) {
  const repo = repoOf(ref)
  if (repo === undefined) return askCwdRepo($)
  if (repo === null) return
  const key = keyFor(repo, ref.number)
  const hit = cache.get(key)
  if (hit?.loading) return
  const at = now()
  if (at < parkedUntil) {
    if (!hit) cache.set(key, { at, loading: false, error: rateMessage(parkedUntil) })
    return
  }
  // A known answer waits for its repo's turn, and then the whole repo goes in one query: a render
  // runs want for every reference it holds, and the timer redraws every message.
  const numbers = toAsk(repoEntries(repo), ref.number, force, sched.get(repo.toLowerCase()), at)
  if (!numbers.length) return
  for (const n of numbers) cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: true })
  const queued = queue.get(repo) ?? new Set<number>()
  numbers.forEach((n) => queued.add(n))
  queue.set(repo, queued)
  if (!flushQueued) {
    flushQueued = true
    // One render asks for every reference it holds: send them as one query per repo.
    void Promise.resolve().then(() => flush($))
  }
}

const FIELDS = `
  __typename
  ... on PullRequest { number title url state isDraft author { login } additions deletions changedFiles reviewDecision mergeStateStatus createdAt updatedAt mergedAt closedAt headRefName baseRefName
    statusCheckRollup { contexts(first: 100) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
      nodes { __typename ... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } }
    latestReviews(first: 20) { nodes { state author { login } } }
    reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
    reviewThreads(first: 100) { nodes { isResolved path line } }
    files(first: 4) { nodes { path additions deletions } } }
  ... on Issue { number title url state stateReason author { login } comments { totalCount } createdAt updatedAt closedAt }`

async function flush($: EngineInterface) {
  flushQueued = false
  const jobs = [...queue].flatMap(([repo, numbers]) => {
    const all = [...numbers]
    const chunks: number[][] = []
    for (let i = 0; i < all.length; i += BATCH) chunks.push(all.slice(i, i + BATCH))
    return chunks.map((chunk) => ({ repo, chunk }))
  })
  queue.clear()
  await syncClock($)
  const start = now()
  const clean = await Promise.all(jobs.map(({ repo, chunk }) => fetchChunk($, repo, chunk, start)))
  for (const repo of new Set(jobs.map((j) => j.repo))) {
    const failed = jobs.some((j, i) => j.repo === repo && !clean[i])
    sched.set(repo.toLowerCase(), nextSched(sched.get(repo.toLowerCase()), repoEntries(repo).map(([, e]) => e), failed, start))
  }
  $.ui.invalidate('ui.render')
}

// The token from gh, kept in memory only: never in the store, a log, an error or a toast. null:
// none, so queries go through gh until it is asked again.
let token: Promise<string | null> | undefined
let tokenAt = 0
let noToken = false
// A token GitHub refused twice: gh answers until then.
let directOffUntil = 0
// GitHub's rate limit holds every request, through HTTP or gh, until then.
let parkedUntil = 0
let parks = 0
const GRAPHQL_URL = 'https://api.github.com/graphql'
// A token gh could not give, or one GitHub refuses again after a re-read, is asked for again after this.
const TOKEN_RETRY_MS = 300_000
// GitHub asks for at least a minute after a secondary limit that names no time.
const LIMIT_MS = 60_000
// gh's token for github.com: GH_HOST or a GitHub Enterprise default host would hand over another
// host's token, and this one goes to api.github.com.
const TOKEN_ARGV = ['gh', 'auth', 'token', '--hostname', 'github.com']
const readToken = ($: EngineInterface) => {
  tokenAt = now()
  token = $.process.run(TOKEN_ARGV, { timeoutMs: 15_000 })
    .then((o) => (o.exitCode === 0 && o.stdout.trim() ? o.stdout.trim() : null), () => null)
    .then((t) => ((noToken = !t), t))
  return token
}
// A timeout or a locked keyring at startup should not pin the session to gh.
const currentToken = ($: EngineInterface) => (!token || (noToken && now() - tokenAt >= TOKEN_RETRY_MS) ? readToken($) : token)
// Repos that got a 401 on the same token share one re-read.
const reread = ($: EngineInterface, used: Promise<string | null>) => (token === used ? readToken($) : token!)

// The longest GitHub asks to wait: its primary limit resets every hour.
const MAX_PARK_MS = 3_600_000
const rateMessage = (until: number) => `GitHub rate limit: retrying at ${new Date(until).toTimeString().slice(0, 5)}`
// GitHub's rate limits: the primary one answers 200 with a RATE_LIMITED error, a secondary one 403
// or 429. `blocked`: the answer holds no data. `until`: when GitHub says to ask again, if it says.
function rateLimit(status: number, headers: Record<string, string>, stdout: string, stderr: string, at: number): { blocked: boolean; until?: number } | undefined {
  let typed = false
  try { typed = ((JSON.parse(stdout) as { errors?: { type?: string }[] }).errors ?? []).some((e) => e?.type === 'RATE_LIMITED') } catch {}
  const empty = headers['x-ratelimit-remaining'] === '0'
  const blocked = typed || status === 429 || (status === 403 && (headers['retry-after'] !== undefined || empty || /rate limit/i.test(stdout))) || (status !== 200 && /rate limit/i.test(stderr))
  if (!blocked && !empty) return undefined
  const retry = Number(headers['retry-after'])
  const reset = Number(headers['x-ratelimit-reset']) * 1000
  const until = retry > 0 ? at + retry * 1000 : reset > at ? reset : undefined
  // A wrong clock or a bad header should not park the session for days.
  return { blocked, until: until === undefined ? undefined : Math.min(until, at + MAX_PARK_MS) }
}

type Out = { stdout: string; stderr: string; exitCode: number; limited?: number }
type Answer = { status: number; headers: Record<string, string>; out: Out }
// A gh spawn costs about 40 ms of CPU per poll; $.http keeps the connection to GitHub and costs a
// fraction. gh stays the fallback: an older build without $.http, no token, or one GitHub refuses.
// Answers come back in gh's shape (body on stdout, status on stderr) so one reader handles both.
async function graphql($: EngineInterface, query: string): Promise<Out> {
  if (now() < parkedUntil) return { stdout: '', stderr: rateMessage(parkedUntil), exitCode: 1, limited: parkedUntil }
  // The query goes in on stdin: about 900 characters a PR, so a batch of 40 (36,000) passes
  // Windows' 32,767-character command line, and gh would not start.
  const viaGh = async (): Promise<Answer> => {
    const out = await $.process.run(['gh', 'api', 'graphql', '--input', '-'], { stdin: JSON.stringify({ query }), timeoutMs: 20_000 })
    const exitCode = out.exitCode ?? -1
    return { status: exitCode === 0 ? 200 : 0, headers: {}, out: { stdout: out.stdout, stderr: out.stderr, exitCode } }
  }
  const direct = async (t: string): Promise<Answer> => {
    // Not followed: a redirect would carry the token to another place.
    const res = await $.http.fetch(GRAPHQL_URL, {
      method: 'POST', timeoutMs: 20_000, body: JSON.stringify({ query }), redirect: 'manual',
      headers: { Authorization: `bearer ${t}`, 'User-Agent': 'pullywog', 'Content-Type': 'application/json' },
    })
    if (res.status >= 300 && res.status < 400) throw new Error(`HTTP ${res.status}`)
    let why = ''
    try { why = String((JSON.parse(res.text) as { message?: string }).message ?? '') } catch {}
    const stderr = res.ok ? (res.text.trim() ? '' : `HTTP ${res.status}`) : `HTTP ${res.status}${why ? `: ${why}` : ''}`
    return { status: res.status, headers: res.headers ?? {}, out: { stdout: res.text, stderr, exitCode: res.ok ? 0 : 1 } }
  }
  const send = async (): Promise<Answer> => {
    if (now() < directOffUntil) return viaGh()
    const used = currentToken($)
    const t = await used
    if (!t) return viaGh()
    try {
      const r = await direct(t)
      if (r.status !== 401) return r
      // A token refreshed or revoked since: gh has the current one.
      const next = await reread($, used)
      const again = next && next !== t ? await direct(next) : undefined
      if (again && again.status !== 401) return again
      directOffUntil = now() + TOKEN_RETRY_MS
      return viaGh()
    } catch (err) {
      // A missing $ call throws a TypeError on a build without $.http. It also stands for a fetch
      // that failed for a while, so it turns HTTP off only as long as a refused token does.
      if (err instanceof TypeError) directOffUntil = now() + TOKEN_RETRY_MS
      return viaGh()
    }
  }
  const r = await send()
  const limit = rateLimit(r.status, r.headers, r.out.stdout, r.out.stderr, now())
  if (!limit) {
    parks = 0
    return r.out
  }
  parkedUntil = limit.until ?? now() + Math.min(LIMIT_MS * 2 ** parks++, SLOW_MS)
  return limit.blocked ? { stdout: '', stderr: rateMessage(parkedUntil), exitCode: 1, limited: parkedUntil } : { ...r.out, limited: parkedUntil }
}

type GqlError = { message: string; type?: string; path?: (string | number)[] }
// Whether every number got an answer: a failure backs the repo off.
// `at`: when the query went, the time the repo's schedule counts from too, so a number of the
// busiest delay is due on the same turn as its repo.
async function fetchChunk($: EngineInterface, repo: string, numbers: number[], at: number): Promise<boolean> {
  const [owner, name] = repo.split('/')
  const query = `query { viewer { login } repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${numbers.map((n) => `n${n}: issueOrPullRequest(number: ${n}) { ${FIELDS} }`).join('\n')} } }`
  // A failure keeps the last good answer on the chip and the card, and only marks it for a retry.
  const failOne = (n: number, error: string) => cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: false, error })
  const fail = (error: string) => (numbers.forEach((n) => failOne(n, error)), false)
  // Not a failure to back off from: the entries' own delay holds the repo at 5 minutes.
  const denied = (a: Access) => {
    if (globalAccess(a)) setAccess($, a)
    for (const n of numbers) cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: false, error: undefined, access: a })
    return true
  }
  try {
    const out = await graphql($, query)
    // A rate-limit park is GitHub asking for patience, not a setup step: it keeps its own message.
    const a = out.limited ? undefined : classifyAccess(out)
    if (a) return denied(a)
    if (out.limited && out.exitCode !== 0) return fail(out.stderr)
    const read = readGh<{ data?: { viewer?: { login: string } | null; repository?: Record<string, Raw | null> | null }; errors?: GqlError[] }>(out.stdout, out.stderr, out.exitCode)
    if ('error' in read) return fail(read.error)
    const body = read.body
    viewer = body.data?.viewer?.login ?? viewer
    const found = body.data?.repository
    const errors = body.errors ?? []
    if (found) setAccess($, undefined)
    if (!found) return fail(errors[0]?.message ?? `GitHub sent no data (${out.stderr.trim().split('\n')[0] || `gh exited ${out.exitCode}`})`)
    // Only a NOT_FOUND on a number's own alias makes it no reference: a null from a timeout on a
    // large statusCheckRollup, or SAML, is a failure to retry.
    const notFound = new Set(errors.filter((e) => e.type === 'NOT_FOUND').map((e) => e.path?.[1]))
    let clean = true
    for (const n of numbers) {
      const raw = found[`n${n}`]
      if (raw) cache.set(keyFor(repo, n), { at, loading: false, item: toItem(repo, raw) })
      else if (notFound.has(`n${n}`)) cache.set(keyFor(repo, n), { at, loading: false, missing: true })
      else {
        clean = false
        failOne(n, errors.find((e) => e.path?.[1] === `n${n}`)?.message ?? errors[0]?.message ?? `GitHub sent no data for #${n}`)
      }
    }
    return clean
  } catch (err) {
    // An older build's $.process.run may throw where gh cannot start.
    const a = classifyAccess({ stdout: '', stderr: String(err), exitCode: -1 })
    if (a) return denied(a)
    return fail(String(err))
  }
}

type Count = { state: string; count: number }
type Raw = {
  __typename: 'PullRequest' | 'Issue'
  number: number; title: string; url: string; state: string; isDraft?: boolean; stateReason?: string | null
  author?: { login: string } | null; additions?: number; deletions?: number; changedFiles?: number; reviewDecision?: string | null; mergeStateStatus?: string | null
  createdAt?: string; updatedAt?: string; mergedAt?: string | null; closedAt?: string | null; headRefName?: string | null; baseRefName?: string | null
  statusCheckRollup?: {
    contexts: {
      totalCount: number; checkRunCountsByState?: Count[]; statusContextCountsByState?: Count[]
      nodes?: { __typename: string; name?: string; conclusion?: string | null; detailsUrl?: string | null; context?: string; state?: string; targetUrl?: string | null }[]
    }
  } | null
  latestReviews?: { nodes: { state: string; author?: { login: string } | null }[] }
  reviewRequests?: { nodes: { requestedReviewer?: { login?: string } | null }[] }
  reviewThreads?: { nodes: { isResolved: boolean; path: string; line: number | null }[] }
  files?: { nodes: { path: string; additions: number; deletions: number }[] }
  comments?: { totalCount: number }
}

const OK = ['SUCCESS', 'NEUTRAL', 'SKIPPED']
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']

function ago(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day']
  return n === 0 ? 'just now' : `${n} ${unit}${n === 1 ? '' : 's'} ago`
}

function toItem(repo: string, raw: Raw): Item {
  const author = raw.author?.login ?? 'ghost'
  if (raw.__typename === 'Issue') {
    const state = raw.state === 'OPEN' ? 'OPEN' : raw.stateReason === 'NOT_PLANNED' ? 'NOT_PLANNED' : 'COMPLETED'
    const when = state === 'OPEN' ? `opened ${ago(raw.createdAt)}` : `closed ${ago(raw.closedAt)}`
    return { kind: 'issue', number: raw.number, repo, title: raw.title, url: raw.url, state, author, when, created: raw.createdAt, updated: raw.updatedAt, comments: raw.comments?.totalCount ?? 0 }
  }
  const contexts = raw.statusCheckRollup?.contexts
  const counts = [...(contexts?.checkRunCountsByState ?? []), ...(contexts?.statusContextCountsByState ?? [])]
  const sum = (states: string[]) => counts.filter((c) => states.includes(c.state)).reduce((a, c) => a + c.count, 0)
  const total = contexts?.totalCount ?? 0
  const ok = sum(OK)
  const failed = sum(FAILED)
  const failing = (contexts?.nodes ?? []).filter((c) => FAILED.includes(c.conclusion ?? c.state ?? '')).map((c) => ({ name: c.name ?? c.context ?? '?', url: c.detailsUrl ?? c.targetUrl ?? undefined }))
  const reviews = raw.latestReviews?.nodes ?? []
  const by = (s: string) => reviews.filter((r) => r.state === s).map((r) => r.author?.login ?? 'ghost')
  const state = raw.state === 'OPEN' && raw.isDraft ? 'DRAFT' : raw.state
  const when = state === 'MERGED' ? `merged ${ago(raw.mergedAt)}` : state === 'CLOSED' ? `closed ${ago(raw.closedAt)}` : `opened ${ago(raw.createdAt)}`
  return {
    kind: 'pr', number: raw.number, repo, title: raw.title, url: raw.url, state, author, when,
    created: raw.createdAt, updated: raw.updatedAt, head: raw.headRefName ?? undefined, base: raw.baseRefName ?? undefined,
    additions: raw.additions, deletions: raw.deletions, changedFiles: raw.changedFiles,
    review: raw.reviewDecision ?? undefined, mergeState: raw.mergeStateStatus ?? undefined, checks: { ok, failed, pending: Math.max(0, total - ok - failed), total }, failing,
    approvedBy: by('APPROVED'), changesBy: by('CHANGES_REQUESTED'),
    requested: (raw.reviewRequests?.nodes ?? []).flatMap((r) => r.requestedReviewer?.login ?? []),
    threads: (raw.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).map((t) => ({ path: t.path, line: t.line })),
    files: raw.files?.nodes ?? [],
  }
}

const color = (item: Item) => STATE_COLOR[item.state] ?? C.dim

const short = (url: string) => url.replace(/^https:\/\//, '')

// ---------- /pullywog ----------

// The command's output is text, not elements. SGR 30-37 and 90 are the 16 palette slots the
// ansi256(n < 16) rule protects, so a terminal theme recolors them.
const SGR = { open: 32, merged: 35, closed: 31, draft: 90, warn: 33, dim: 90 } as const
type Tone = keyof typeof SGR
const paint = (tone: Tone, text: string) => `\x1b[${SGR[tone]}m${text}\x1b[39m`

// ---- shared help: begin ----
// The text between these markers is the same in pi/prs.ts and claude/register.tsx, which cannot
// import: pi/tests.ts checks that the two copies match.
// What pullywog knows about GitHub, for the help's last line. `signedIn`: some query got an answer.
// `failing`: why the last queries got none, when that is not access or a rate limit.
type GithubState = { access?: 'no-gh' | 'signed-out'; limitedUntil?: number; signedIn: boolean; failing?: string; repos: number; nextMs?: number }

// The widest help line: Claude Code's `  ⎿  ` gutter takes 5 of an 80-column terminal, Pi's 1.
const HELP_WIDTH = 75
const cutTo = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s)

function githubLine(g: GithubState): string {
  if (g.access === 'no-gh') return 'gh not installed: https://cli.github.com, then gh auth login'
  if (g.access === 'signed-out') return 'signed out: run gh auth login'
  if (g.limitedUntil) return `rate limited: retrying at ${new Date(g.limitedUntil).toTimeString().slice(0, 5)}`
  if (!g.signedIn) return g.failing ? cutTo(`no answer from GitHub yet: ${g.failing.split('\n')[0]}`, HELP_WIDTH - 12) : 'not checked yet'
  // An overdue check waits for a draw: no time to promise then.
  const next = g.nextMs === undefined || g.nextMs <= 0 ? '' : ` · next check in ${Math.ceil(g.nextMs / 1000)} s`
  return `signed in · ${g.repos} repo${g.repos === 1 ? '' : 's'}${next}`
}

// The /pullywog help, the same text in both agents with each host's own keys. Every line fits
// HELP_WIDTH, so the transcript never wraps one in the middle of a column.
// `named`: false where the host already prints the plugin's name before a command's output.
function helpLines(host: 'claude' | 'pi', version: string | undefined, g: GithubState, color = true, named = true): string[] {
  const p = (tone: Tone, s: string) => (color ? paint(tone, s) : s)
  const row = (name: string, text: string) => `${name.padEnd(12)}${text}`
  const claude = host === 'claude'
  return [
    [named ? 'pullywog' : '', version ?? ''].filter(Boolean).join(' ').concat(named || version ? ' · ' : '', 'GitHub PRs in the transcript'),
    '',
    row('references', 'owner/repo#1234 or a GitHub link get a state dot'),
    row('', 'a bare #1234 stays text: it names no repo'),
    row('', claude ? 'hover: card · ctrl+click a link in the card: open it' : 'hover: card · ctrl+click a reference: open it'),
    row('track', "click a reference: tracks it in lilypad's band"),
    row('', '(install lilypad for the band; without it a click does nothing)'),
    row('marks', `${p('open', '⬤')} open · ${p('draft', '⬤')} draft · ${p('merged', '⬤')} merged · ${p('closed', '⬤')} closed · ${p('dim', '○')} loading`),
    row('', `${p('dim', 'x')} failed · ${p('dim', '?')} gh not set up`),
    row('github', githubLine(g)),
  ]
}

// `/pullywog <sub>`: the one command both agents register. Tracking moved to lilypad.
type Sub = { sub: 'help' } | { sub: 'unknown'; word: string }
const SUBS = ['help'] as const
const USAGE = '/pullywog help'
function parseCommand(args: string): Sub {
  const [word = ''] = args.trim().split(/\s+/)
  const sub = word.toLowerCase()
  return !sub || sub === 'help' ? { sub: 'help' } : { sub: 'unknown', word }
}
// One line: the help would push the mistake off a short screen.
const unknownLine = (word: string) => `unknown: ${cutTo(word, 12)} · ${USAGE}`
// What both agents tell the model: a bare #1234 gets no chip, so a reference it means to show
// has to name its repo. `repo`: the folder's GitHub repo, when gh named one.
function modelNote(repo?: string | null): string {
  return [
    'When you mention a GitHub pull request or issue, write it as a markdown link to it, e.g. [#1234](https://github.com/owner/repo/pull/1234), or as owner/repo#1234.',
    'pullywog shows a status chip only for references that name their repo; a bare #1234 stays plain text.',
    ...(repo ? [`This folder's GitHub repo is ${repo}.`] : []),
  ].join(' ')
}
// ---- shared help: end ----

async function pluginVersion($: EngineInterface): Promise<string | undefined> {
  try {
    const raw = await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)
    return String((JSON.parse(String(raw)) as { version?: unknown }).version ?? '') || undefined
  } catch {
    return undefined
  }
}

function githubState(): GithubState {
  // The repos a reply named: their keys in the cache, as `owner/repo#1234`.
  const repos = new Set([...cache.keys()].map((k) => k.slice(0, k.lastIndexOf('#'))))
  const at = now()
  const failed = [...cache.values()].filter((e) => e.error && !e.access).sort((a, b) => b.at - a.at)[0]
  // Nothing polls on its own: a repo waits for a draw, so the line promises no next check.
  return { access, limitedUntil: parkedUntil > at ? parkedUntil : undefined, signedIn: !!viewer, failing: failed?.error, repos: repos.size }
}

// What a plain click on a reference hands to lilypad: the PR or issue, and when, so a second click
// on the same one is a new value too. lilypad hooks this value's `state.set`; without lilypad nobody
// hears it, and the click does nothing.
const TRACK = { plugin: 'pullywog', key: 'track' } as const
async function handOff($: EngineInterface, repo: string, number: number) {
  try {
    await $.state.set(TRACK, { repo, number, at: Date.now() })
  } catch {}
}

// ---------- Drawing ----------

export const register: Register = (on, options) => {
  // `card` (the default) or `github`, from the plugin's settings.
  const style = String(options.cardStyle ?? 'card').trim().toLowerCase() === 'github' ? 'github' : 'card'
  on('session.start', async ($, e, next) => {
    try { await $.command.register({ name: 'pullywog', description: 'pullywog: help', argumentHint: 'help' }) } catch {}
    // Asked now: the model note waits only 2 s for it before the first prompt.
    void cwdRepoNow($).catch(() => {})
    return next(e)
  })
  // A bare #1234 gets no chip: ask the model to name the repo of each reference.
  on('prompt.context', async ($, e, next) => {
    // The hook holds the first request: gh gets 2 s to name the repo, then the note goes without it.
    // gh starts first, so it runs while the hooks below answer.
    const asking = cwdRepoNow($).catch(() => null)
    const out = await next(e)
    const stop = new AbortController()
    let repo: string | null = null
    try {
      repo = await Promise.race([asking, $.clock.sleep(2000, { signal: stop.signal }).then(() => null, () => null)])
    } catch {}
    stop.abort()
    return { ...out, blocks: [...out.blocks.filter((b) => b.name !== 'pullywog'), { name: 'pullywog', text: modelNote(repo) }] }
  }).catch(($, e, next) => next(e))
  // A command that throws would print the engine's error: say what failed as the command's output.
  const answer = async (text: () => Promise<string>) => {
    try {
      return { text: await text(), isTextDisplayOnly: true as const }
    } catch (err) {
      return { text: `pullywog failed: ${String(err)}`, isTextDisplayOnly: true as const }
    }
  }
  on('command.run', { command: 'pullywog' }, ($, e) => answer(async () => {
    const p = parseCommand(e.args ?? '')
    if (p.sub === 'unknown') return unknownLine(p.word)
    await syncClock($)
    // NO_COLOR, or a surface without color: plain text.
    return helpLines('claude', await pluginVersion($), githubState(), !e.presentation?.isColorless, false).join('\n')
  }))
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    const parsed = blocks(e.props.text)
    const refs = parsed.flatMap(blockRefs)
    if (!refs.length) return next(e)
    await syncClock($)
    for (const r of refs) want($, r)
    // A bare #1234 gets no chip, but the model note names the folder's repo: ask gh again once it
    // could not, so the next request's note has it.
    if (access && cwdRepo === null) void cwdRepoNow($)

    const { Box, Text, Markdown, Link } = $.ui.resolve(e)
    const id = `pr-${e.requestId}`
    // The reply's room: the terminal less its two-cell indent.
    const columns = Math.max(20, (e.viewport?.columns ?? 100) - 2)
    let serial = 0

    const span = (text: string, c?: string, extra: { bold?: boolean; italic?: boolean; underline?: boolean; backgroundColor?: string } = {}) => Text({ color: c, ...extra, children: [text] })

    // A card is drawn as text rows padded to its full width: a Box background paints only the cells
    // that hold text, so the transcript under a short row would show through.
    // `href` draws the run as a Link: an OSC 8 hyperlink that ctrl+click opens, inside the filled row.
    type Seg = { text: string; color?: string; bold?: boolean; underline?: boolean; backgroundColor?: string; href?: string }
    const profile = (login: string) => `https://github.com/${login}`
    // `@login` linked to the profile; the signed-in user reads "you", unlinked.
    const person = (login: string, c?: string): Seg => (login === viewer ? { text: 'you', color: c } : { text: `@${login}`, color: c ?? C.link, href: profile(login) })
    // A run that ctrl+click opens, in its own color, plain text when there is no target. Links carry no
    // underline of their own: the terminal draws its dotted hyperlink underline, which a solid one hides.
    const linked = (text: string, href: string | undefined, c?: string): Seg => (href ? { text, color: c, href } : { text, color: c })
    // The title with its `#123`, `owner/repo#123` and GitHub URLs as links; GitHub sends an issue URL of a PR to the PR.
    const titleSegs = (item: Item): Seg[] =>
      pieces(item.title, true).map((p) =>
        'ref' in p
          ? { text: p.ref.label, color: C.link, bold: true, href: `https://github.com/${p.ref.repo ?? item.repo}/issues/${p.ref.number}` }
          : { text: p.text, bold: true })
    const people = (logins: string[], c?: string): Seg[] => logins.flatMap((l, i) => [...(i ? [{ text: ', ', color: c }] : []), person(l, c)])
    // A fixed dark gray (#303030), as the mockup's card: palette black is the terminal background in
    // most dark schemes, so a card filled with it shows no edge. Mods get no theme background key.
    const BG = 'ansi256(236)'
    const INNER = CARD_WIDTH - 4 // two border cells and one blank cell on each side
    const seg = (text: string, c?: string, extra: Omit<Seg, 'text' | 'color'> = {}): Seg => ({ text, color: c, ...extra })
    const fill = (segs: Seg[]): RenderElement[] => {
      const rows: Seg[][] = [[]]
      let used = 0
      for (const s of segs) {
        for (const word of s.text.split(/(?<=\s)/)) {
          let rest = word
          while (rest) {
            const room = INNER - used
            // A full row, or a word that does not fit after others: start a new row. Each pass takes at
            // least one character, so the loop always ends.
            if (room <= 0 || (used > 0 && rest.trimEnd().length > room)) {
              rows.push([])
              used = 0
              rest = rest.trimStart()
              continue
            }
            const take = rest.slice(0, room)
            rows[rows.length - 1]!.push({ ...s, text: take })
            used += take.length
            rest = rest.slice(take.length)
          }
        }
      }
      const same = (a: Seg, b: Seg) => a.color === b.color && a.bold === b.bold && a.underline === b.underline && a.backgroundColor === b.backgroundColor && a.href === b.href
      const merged = rows.map((row) => row.reduce<Seg[]>((out, s) => {
        const last = out[out.length - 1]
        if (last && same(last, s)) last.text += s.text
        else out.push({ ...s })
        return out
      }, []))
      return merged.map((row) => {
        const width = row.reduce((n, s) => n + s.text.length, 0)
        return Text({ backgroundColor: BG, children: ['  ', ...runs(row, BG), ' '.repeat(Math.max(0, INNER - width) + 2)] })
      })
    }
    // Each run as Text on the fill, and as a Link around it when it has a target.
    const runs = (row: Seg[], bg: string) =>
      row.map((s) => {
        const run = Text({ color: s.color, bold: s.bold, underline: s.underline, backgroundColor: s.backgroundColor ?? bg, children: [s.text] })
        return s.href ? Link({ href: s.href, children: [run] }) : run
      })
    // The fill is the card's edge. A box-drawing line runs through the middle of its cell, so a border
    // cell either leaves a dark half inside the line or a gray half outside it.
    const edge = () => Text({ backgroundColor: BG, children: [' '.repeat(CARD_WIDTH)] })

    // The card's rows under the title, as the mockup: who and when, size, checks, reviews, threads.
    const facts = (item: Item): Seg[][] => {
      if (item.kind === 'issue') return [[person(item.author), seg(` · ${item.when} · `, C.dim), linked(`${item.comments} comments`, item.url, C.dim)]]
      const c = item.checks!
      const rows: Seg[][] = [
        [person(item.author), seg(` · ${item.when} · `, C.dim), seg(`+${item.additions}`, C.open), seg(' '), seg(`−${item.deletions}`, C.closed), seg(' · ', C.dim), linked(`${item.changedFiles} files`, `${item.url}/files`, C.dim)],
      ]
      if (c.total) {
        rows.push([
          seg('✓', C.open), seg(' '), linked(`${c.ok} of ${c.total} checks`, `${item.url}/checks`),
          ...(item.failing?.length
            ? [seg(' · '), seg('x ', C.closed), linked(item.failing[0]!.name, item.failing[0]!.url, C.closed), ...(item.failing.length > 1 ? [seg(` +${item.failing.length - 1}`, C.closed)] : [])]
            : []),
          ...(c.pending ? [seg(' · '), seg(`● ${c.pending} running`, C.warn)] : []),
        ])
      }
      const reviews: Seg[] = []
      if (item.approvedBy?.length) reviews.push(seg('✓', C.open), seg(' approved by '), ...people(item.approvedBy))
      if (item.changesBy?.length) reviews.push(...(reviews.length ? [seg(' · ')] : []), seg('● changes requested by ', C.warn), ...people(item.changesBy, C.warn))
      rows.push(reviews.length ? reviews : [seg(REVIEW_WORD[item.review ?? ''] ?? 'no reviews yet', C.dim)])
      if (item.threads?.length) rows.push([linked(`${item.threads.length} open review thread${item.threads.length === 1 ? '' : 's'}`, item.url)])
      return rows
    }

    // Opens upward: rows drawn after the reference would paint over a card below it.
    const popup = (rows: Seg[][]) =>
      Box({
        position: 'absolute', bottom: 1, left: 0, display: 'none', hover: { display: 'flex' },
        flexDirection: 'column', width: CARD_WIDTH,
        children: [edge(), ...rows.flatMap((r) => fill(r)), edge()],
      })

    // The setup card: what to install or run before pullywog can read GitHub.
    const accessCard = (a: Access, repo: string) =>
      popup(accessLines(a, repo).map((row) => row.map((r) => seg(r.text, r.tone === 'link' ? C.link : r.tone === 'accent' ? 'suggestion' : undefined, r.href ? { href: r.href } : {}))))

    const card = (item: Item) =>
      popup([
        [seg(` ${STATE_WORD[item.state] ?? item.state} `, 'ansi256(0)', { backgroundColor: color(item), bold: true }), seg('  '), linked(item.repo, `https://github.com/${item.repo}`, C.dim), seg(' '), linked(`#${item.number}`, item.url, C.dim)],
        titleSegs(item),
        ...facts(item),
        [seg(short(item.url), C.link, { href: item.url })],
      ])

    // `cardStyle: github`, design 9, laid out as GitHub's own hover card: the repo and the day it was
    // opened; the state dot, title and number; the branches; one footer row with the review and checks.
    const githubCard = (item: Item) => {
      const repoUrl = `https://github.com/${item.repo}`
      const rows: Seg[][] = [
        [linked(item.repo, repoUrl, C.link), seg(` on ${day(item.created)}`, C.dim)],
        [],
        [seg(`${DOT} `, color(item)), ...titleSegs(item), seg(' '), linked(`#${item.number}`, item.url, C.dim)],
      ]
      if (item.head && item.base) {
        rows.push([linked(item.head, `${repoUrl}/tree/${item.head}`, C.code), seg(' → ', C.dim), linked(item.base, `${repoUrl}/tree/${item.base}`, C.code)])
      }
      // Design 9c: the footer opens with who opened it, then the review and the checks.
      const foot: Seg[] = [seg('opened by ', C.dim), person(item.author), seg(' · ', C.dim)]
      if (item.kind === 'issue') foot.push(linked(`${item.comments} comments`, item.url, C.dim))
      // Your own review reads as the mockup says it, short enough to keep the footer on one row.
      else if (item.changesBy?.length === 1 && item.changesBy[0] === viewer) foot.push(seg('● you requested changes', C.warn))
      else if (item.changesBy?.length) foot.push(seg('● changes requested by ', C.warn), ...people(item.changesBy, C.warn))
      else if (item.approvedBy?.length === 1 && item.approvedBy[0] === viewer) foot.push(seg('✓ you approved', C.open))
      else if (item.approvedBy?.length) foot.push(seg('✓ approved by ', C.open), ...people(item.approvedBy, C.open))
      else foot.push(seg(REVIEW_WORD[item.review ?? ''] ?? 'no reviews yet', C.dim))
      const c = item.checks
      if (!c?.total) return popup([...rows, [], foot])
      const checks = linked(`${c.failed ? 'x' : '✓'} ${c.ok} of ${c.total} checks`, `${item.url}/checks`, c.failed ? C.closed : C.open)
      // A long login would wrap the checks in the middle: then they take a row of their own.
      const fits = foot.reduce((n, s) => n + s.text.length, 0) + 3 + checks.text.length <= INNER
      return popup([...rows, [], ...(fits ? [[...foot, seg(' · ', C.dim), checks]] : [foot, [checks]])])
    }

    // A reference where the text has it: the state dot, the number as a link, the card on hover.
    const reference = (ref: Ref) => {
      const entry = entryOf(ref)
      // No such PR or issue: the number stays the text Claude wrote, with no dot and no card.
      if (entry?.missing) return span(ref.label)
      const item = entry?.item
      // A gray filled dot is a draft; loading is hollow and a failed lookup a cross, so neither reads as a state.
      // Gray when GitHub did not answer: a dot keeps the last state it knew, an x had none.
      const dot = entry?.access ? span('? ', C.dim) : item ? span(`${DOT} `, entry?.error ? C.dim : color(item)) : span(entry?.error ? 'x ' : '○ ', C.dim)
      const label = item
        ? Markdown({
            key: `${id}-link-${serial}`, text: `[${ref.label}](${item.url})`,
            // A plain click hands it to lilypad's band; ctrl+click still opens GitHub.
            pressableLinks: [item.url], onLinkPress: () => handOff($, item.repo, item.number),
          })
        : span(ref.label, C.link, { underline: true })
      const pop = entry?.access ? [accessCard(entry.access, repoOf(ref) ?? 'this repo')]
        : item ? [style === 'github' ? githubCard(item) : card(item)] : entry?.error ? [popup([[seg(entry.error, C.closed)]])] : []
      return Box({ key: `${id}-ref-${serial++}`, flexShrink: 0, children: [dot, label, ...pop] })
    }

    // The cells a reference takes: its label, plus the dot and a space unless it turned out missing.
    const refWidth = (ref: Ref) => ref.label.length + (entryOf(ref)?.missing ? 0 : 2)


    type Style = { bold?: boolean; italic?: boolean }

    // One unit of inline layout and the cells it takes: a word with its trailing space, a code span, a
    // link or a reference. A table wraps its cells by these widths itself, so its bars match each row.
    type Atom = { el: RenderElement; w: number; text?: string; color?: string; style?: Style }
    const word = (text: string, style: Style, c?: string): Atom => ({ el: span(text, c, { ...style }), w: text.length, text, color: c, style })
    const element = (el: RenderElement, w: number): Atom => ({ el, w })
    // Without its trailing space: what must fit before the line ends.
    const inner = (a: Atom) => (a.text !== undefined ? a.text.trimEnd().length : a.w)

    // Plain words that wrap one by one, with the references among them drawn in place.
    const words = (text: string, style: Style): Atom[] =>
      pieces(text).flatMap((p) =>
        'ref' in p ? [element(reference(p.ref), refWidth(p.ref))] : p.text.split(/(?<=\s)/).filter(Boolean).map((w) => word(w.replace(/\s+$/, ' '), style)))

    // Inline markdown over the whole line first, references second: a reference can sit inside a bold
    // or italic span, and splitting at it first would leave the span's markers unmatched, drawn as `**`.
    const flow = (text: string, base: Style = {}): RenderElement[] => atoms(text, base).map((a) => a.el)
    const atoms = (text: string, base: Style = {}): Atom[] => {
      const out: Atom[] = []
      const style: Style = { ...base }
      let buffer = ''
      const flush = () => {
        if (buffer) out.push(...words(buffer, style))
        buffer = ''
      }
      let i = 0
      while (i < text.length) {
        const ch = text[i]!
        const rest = text.slice(i)
        const link = /^\[([^\]]+)\]\((https?:[^)\s]+)\)/.exec(rest)
        const code = ch === '`' ? text.indexOf('`', i + 1) : -1
        const strong = rest.startsWith('**') || rest.startsWith('__') ? rest.slice(0, 2) : ''
        const before = text[i - 1] ?? ' '
        const after = text[i + 1] ?? ' '
        if (code > i) {
          flush()
          out.push(word(text.slice(i + 1, code), { bold: style.bold }, C.code))
          i = code + 1
        } else if (link) {
          flush()
          // Claude often writes a PR as a markdown link, `[#1338](…/pull/1338)`: that is a reference too,
          // drawn with its own label.
          const target = GITHUB_ITEM.exec(link[2]!)
          out.push(target
            ? (() => {
                const ref = { repo: target[1]!, number: Number(target[2]), label: link[1]! }
                return element(reference(ref), refWidth(ref))
              })()
            : element(Markdown({ text: link[0] }), link[1]!.length))
          i += link[0].length
        } else if (strong && (style.bold || text.indexOf(strong, i + 2) > 0)) {
          // A marker opens only when it closes later in the line, so a stray `**` stays text.
          flush()
          style.bold = !style.bold
          i += 2
        } else if ((ch === '*' || ch === '_') && (style.italic ? !/\s/.test(before) : !/[\w*]/.test(before) && !/\s/.test(after) && text.indexOf(ch, i + 1) > 0)) {
          flush()
          style.italic = !style.italic
          i += 1
        } else {
          buffer += ch
          i += 1
        }
      }
      flush()
      return out
    }

    const row = (children: RenderElement[], extra: Record<string, unknown> = {}) => Box({ flexDirection: 'row', flexWrap: 'wrap', ...extra, children })

    // Atoms into lines of at most `width` cells. A plain word longer than a line is cut, so no line
    // pushes the table's bars out of place.
    const wrap = (list: Atom[], width: number): Atom[][] => {
      const lines: Atom[][] = [[]]
      let used = 0
      for (const a of list) {
        let atom = a
        while (true) {
          if (used > 0 && used + inner(atom) > width) {
            lines.push([])
            used = 0
          }
          if (atom.text !== undefined && inner(atom) > width - used) {
            const head = atom.text.slice(0, width - used)
            lines[lines.length - 1]!.push(word(head, atom.style ?? {}, atom.color))
            lines.push([])
            used = 0
            atom = word(atom.text.slice(head.length), atom.style ?? {}, atom.color)
            if (!atom.text!.trim()) break
            continue
          }
          lines[lines.length - 1]!.push(atom)
          used += atom.w
          break
        }
      }
      return lines.filter((l, i) => l.length || i === 0)
    }

    // Claude Code's own table grid, drawn around cells the mod lays out, so the references in them get
    // their dot and card and the table keeps its borders.
    const table = (b: Extract<Block, { kind: 'table' }>) => {
      const count = b.header.length
      const head = b.header.map((h) => atoms(h, { bold: true }))
      const body = b.rows.map((r) => b.header.map((_, c) => atoms(r[c] ?? '')))
      const measure = (list: Atom[]) => list.reduce((n, a) => n + a.w, 0) - (list.length && list[list.length - 1]!.text?.endsWith(' ') ? 1 : 0)
      const widths = b.header.map((_, c) => Math.max(1, measure(head[c]!), ...body.map((r) => measure(r[c]!))))
      // `│ a │ b │`: three cells around each column plus the last bar.
      const room = columns - (3 * count + 1)
      while (widths.reduce((a, w) => a + w, 0) > room) {
        const widest = widths.indexOf(Math.max(...widths))
        if (widths[widest]! <= 8) break
        widths[widest]!--
      }
      const rule = (left: string, mid: string, right: string) => span(left + widths.map((w) => '─'.repeat(w + 2)).join(mid) + right)
      const rows = (cells: Atom[][], center: boolean): RenderElement[] => {
        const wrapped = cells.map((list, c) => wrap(list, widths[c]!))
        const height = Math.max(...wrapped.map((l) => l.length))
        return Array.from({ length: height }, (_, k) =>
          Box({
            flexDirection: 'row',
            children: [
              span('│ '),
              ...wrapped.flatMap((lines, c) => {
                const line = lines[k] ?? []
                const pad = Math.max(0, widths[c]! - measure(line))
                const left = center ? Math.floor(pad / 2) : 0
                return [
                  Box({ width: widths[c], flexShrink: 0, flexDirection: 'row', children: [...(left ? [span(' '.repeat(left))] : []), ...line.map((a) => a.el)] }),
                  span(c < count - 1 ? ' │ ' : ' │'),
                ]
              }),
            ],
          }))
      }
      return Box({
        flexDirection: 'column',
        children: [
          rule('┌', '┬', '┐'),
          ...rows(head, true),
          ...body.flatMap((r) => [rule('├', '┼', '┤'), ...rows(r, false)]),
          rule('└', '┴', '┘'),
        ],
      })
    }

    const draw = (b: Block): RenderElement => {
      if (!blockRefs(b).length) return Markdown({ text: blockText(b) })
      switch (b.kind) {
        case 'table': return table(b)
        case 'heading': return row(flow(b.text, { bold: true }))
        case 'list': return Box({ flexDirection: 'column', children: b.items.map((it) => row([span(/\d/.test(it.marker) ? `${it.marker} ` : '• '), ...flow(it.text)], { paddingLeft: it.indent })) })
        case 'paragraph': return Box({ flexDirection: 'column', children: b.lines.map((l) => row(flow(l))) })
        default: return Markdown({ text: blockText(b) })
      }
    }

    return Box({ flexDirection: 'column', rowGap: 1, children: parsed.map(draw) })
  })
}
