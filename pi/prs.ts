// The parts of the Pi extension that need no Pi host: finding references, the GraphQL query, the
// tracked list and the band's lines. `node --test pi/tests.ts` runs them as they are.

export type Checks = { ok: number; failed: number; pending: number; total: number }
export type Item = {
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
  comments?: number
}
// `access`: GitHub could not be read at all (no gh, not signed in) or not this repo. The entry
// keeps its last answer, but draws a gray ? and the setup card in its place.
export type Entry = { item?: Item; error?: string; missing?: boolean; access?: Access; at: number; loading: boolean }
export type Ref = { repo: string | null; number: number }
export type Tracked = { repo: string; number: number }
export type SavedList = { at: number; items: Tracked[] }

// A failed fetch tries again sooner than a good one: GitHub's 5xx pages pass in seconds.
export const ERROR_TTL_MS = 10_000
// Checks, mergeability and review requests change within seconds of a push; a settled PR can wait
// minutes. Each fetch costs a request against the user's rate limit.
export const FAST_MS = 10_000
export const SLOW_MS = 300_000
// The viewer's own open PR that cannot merge yet waits on a review, a check or a conflict: the
// user wants to merge it the moment it can, so it skips the backoff. About 720 requests an hour
// for each repo holding one.
export const MINE_MS = 5_000
// Below this many GraphQL points left in the hour, the 5 s tier gives way to the 10 s one and its
// backoff: other sessions and the user's own gh calls share the same 5000.
export const QUOTA_FLOOR = 1000
// What GitHub's rateLimit field said on the last answer; resetAt in ms.
export type Quota = { remaining: number; resetAt: number }
export const quotaLow = (q: Quota | undefined, now: number) => !!q && q.remaining < QUOTA_FLOOR && now < q.resetAt
// Which PRs get the 5 s tier: the viewer's own, tracked in the band, while the quota holds. A
// reference that only shows in a reply keeps the old tiers.
export type Mine = (i: Item) => boolean
export const NOBODY: Mine = () => false
export function mineOf(viewer: string, tracked: Tracked[], quota: Quota | undefined, now: number): Mine {
  if (!viewer || quotaLow(quota, now)) return NOBODY
  const keys = new Set(tracked.map((t) => keyFor(t.repo, t.number)))
  return (i) => i.author === viewer && keys.has(keyFor(i.repo, i.number))
}

// How long an answer holds. A merged PR stays merged, and a number GitHub does not know stays unknown.
export function entryDelay(e: Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined, mine: Mine): number {
  if (!e) return 0
  // Installing gh, signing in or getting SSO access takes minutes: asking every 10 s would only spend CPU.
  if (e.access) return SLOW_MS
  if (e.error) return ERROR_TTL_MS
  if (e.missing) return Infinity
  const i = e.item
  if (!i) return 0
  if (i.kind === 'pr' && i.state === 'MERGED') return Infinity
  // A yellow ⇡ can merge already: only a PR that cannot merge yet is worth 5 s.
  if (i.kind === 'pr' && i.state === 'OPEN' && mine(i) && !['ready', 'unstable'].includes(mergeHint(i, i.author) ?? '')) return MINE_MS
  const open = i.kind === 'pr' && (i.state === 'OPEN' || i.state === 'DRAFT')
  // GitHub answers UNKNOWN while it works out mergeability; null means it has no answer to give.
  if (open && (!!i.checks?.pending || i.mergeState === 'UNKNOWN' || i.review === 'REVIEW_REQUIRED')) return FAST_MS
  return SLOW_MS
}
// One query asks for the whole repo, so the repo goes as often as its busiest PR needs.
export const pollDelay = (entries: (Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined)[], mine: Mine) => Math.min(Infinity, ...entries.map((e) => entryDelay(e, mine)))

// When a repo was last asked and how long it waits. A PR waiting days for a review, an EXPECTED
// status or a WAITING check run looks busy for days: each answer that changes nothing doubles the
// wait, so such a repo drifts to the settled rate, and the first change brings it back to 10 s.
export type Sched = { at: number; delay: number; print: string; errors: number }
const printOne = (e: Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined) => {
  const i = e?.item
  if (!i) return e?.missing ? 'missing' : '?'
  return [i.number, i.state, i.checks?.ok, i.checks?.failed, i.checks?.pending, i.checks?.total, i.mergeState, i.review, i.updated].join(':')
}
export const printOf = (entries: (Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined)[]) => entries.map(printOne).join(' ')
// A failed answer backs off too: 10 s, 20 s, 40 s... up to the settled rate.
export function nextSched(prev: Sched | undefined, entries: (Pick<Entry, 'item' | 'error' | 'missing' | 'access'> | undefined)[], failed: boolean, at: number, mine: Mine): Sched {
  if (failed) {
    const errors = (prev?.errors ?? 0) + 1
    return { at, delay: Math.min(ERROR_TTL_MS * 2 ** (errors - 1), SLOW_MS), print: prev?.print ?? '', errors }
  }
  const base = pollDelay(entries, mine)
  const print = printOf(entries)
  const same = base === FAST_MS && !!prev && !prev.errors && prev.print === print
  return { at, delay: same ? Math.min(prev.delay * 2, SLOW_MS) : base, print, errors: 0 }
}
export const isDue = (s: Sched | undefined, now: number) => !s || now - s.at >= s.delay

// The numbers one ask of a reference sends. A known answer waits for its repo's turn, then the
// repo goes in one query: the number asked for and each live one whose own answer has aged, so a
// busy PR does not drag its settled neighbours along every 10 s.
// An entry with no answer that is not a failure (one first seen during a rate limit, or one gh
// cannot read yet) waits only on itself: its repo's schedule may never come round, as a merged PR
// makes it Infinity. A failure keeps its repo's backoff, or a timeout would be asked every 10 s.
const waiting = (e: Entry, s: Sched | undefined) => !e.item && !e.missing && !s?.errors
export function toAsk(entries: [number, Entry][], number: number, force: boolean, s: Sched | undefined, now: number, mine: Mine): number[] {
  const hit = entries.find(([n]) => n === number)?.[1]
  if (hit?.loading) return []
  if (!hit || force) return [number]
  if (waiting(hit, s) ? now - hit.at < entryDelay(hit, mine) : entryDelay(hit, mine) === Infinity || !isDue(s, now)) return []
  // A render asks for its numbers every second: a known one still goes only when its own delay has passed.
  return entries.filter(([, e]) => !e.loading && entryDelay(e, mine) < Infinity && now - e.at >= entryDelay(e, mine)).map(([n]) => n)
}

// The cached answers of one repo, by number, for the schedule and for asking the whole repo at once.
export function repoEntries(cache: Map<string, Entry>, repo: string): [number, Entry][] {
  const prefix = `${repo.toLowerCase()}#`
  return [...cache].filter(([k]) => k.startsWith(prefix)).map(([k, e]): [number, Entry] => [Number(k.slice(prefix.length)), e]).sort((a, b) => a[0] - b[0])
}

// The tracked repos whose turn has come, with the numbers to ask: merged and unknown numbers are left out.
export function duePolls(refs: Tracked[], lookup: (t: Tracked) => Entry | undefined, sched: Map<string, Sched>, now: number, mine: Mine): { repo: string; numbers: number[] }[] {
  const byRepo = new Map<string, Tracked[]>()
  for (const t of refs) byRepo.set(t.repo, [...(byRepo.get(t.repo) ?? []), t])
  const due: { repo: string; numbers: number[] }[] = []
  for (const [repo, list] of byRepo) {
    // Each number waits for its own delay too: a busy PR does not drag a settled one along.
    const live = list.filter((t) => {
      const e = lookup(t)
      return entryDelay(e, mine) < Infinity && !e?.loading && (!e || now - e.at >= entryDelay(e, mine))
    })
    const s = sched.get(repo.toLowerCase())
    if (!live.length || !(isDue(s, now) || live.some((t) => !lookup(t) || waiting(lookup(t)!, s)))) continue
    due.push({ repo, numbers: [...new Set(live.map((t) => t.number))] })
  }
  return due
}

// ---------- Asking GitHub ----------

// Why GitHub cannot be read. no-gh and signed-out hold for every repo; no-repo for one.
export type Access = 'no-gh' | 'signed-out' | 'no-repo'
export const globalAccess = (a: Access | undefined): a is 'no-gh' | 'signed-out' => a === 'no-gh' || a === 'signed-out'

// What a gh run, or a direct answer in gh's shape, says about access. Observed with gh 2.x:
// - gh missing: Node's spawn reports ENOENT (Pi's run gives code -1); a shell says `command not found`, 127.
// - signed out: `gh auth token` exits 1 with `no oauth token found for github.com`; `gh api` exits 4
//   with `To get started with GitHub CLI, please run:  gh auth login`.
// - repo unreadable: GraphQL `NOT_FOUND` on `repository` itself (a number inside it is only missing),
//   or an error naming SAML or SSO enforcement.
export function classifyAccess(out: RunOut): Access | undefined {
  if (out.code !== 0) {
    if (out.code === 127 || /ENOENT|command not found|is not recognized as|No such file or directory/i.test(out.stderr)) return 'no-gh'
    if (out.code === 4 || /gh auth login|no oauth token/i.test(out.stderr)) return 'signed-out'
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
export type CardRun = { text: string; tone?: 'link' | 'accent'; href?: string }
export function accessLines(a: Access, repo: string): CardRun[][] {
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

// `limited`: GitHub's rate limit holds every request until then.
export type RunOut = { stdout: string; stderr: string; code: number; limited?: number }
export type Runner = (argv: string[], init?: { stdin?: string; timeoutMs?: number }) => Promise<RunOut>
export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; ok: boolean; text: string; headers: Record<string, string> }>
export const GRAPHQL_URL = 'https://api.github.com/graphql'
// A token gh could not give, or one GitHub refuses again after a re-read, is asked for again after this.
export const TOKEN_RETRY_MS = 300_000
// GitHub asks for at least a minute after a secondary limit that names no time.
export const LIMIT_MS = 60_000
// gh's token for github.com: GH_HOST or a GitHub Enterprise default host would hand over another
// host's token, and this one goes to api.github.com.
export const TOKEN_ARGV = ['gh', 'auth', 'token', '--hostname', 'github.com']

// The longest GitHub asks to wait: its primary limit resets every hour.
export const MAX_PARK_MS = 3_600_000
export const rateMessage = (until: number) => `GitHub rate limit: retrying at ${new Date(until).toTimeString().slice(0, 5)}`

// GitHub's rate limits: the primary one answers 200 with a RATE_LIMITED error, a secondary one 403
// or 429. `blocked`: the answer holds no data. `until`: when GitHub says to ask again, if it says.
export function rateLimit(status: number, headers: Record<string, string>, stdout: string, stderr: string, now: number): { blocked: boolean; until?: number } | undefined {
  let typed = false
  try { typed = ((JSON.parse(stdout) as { errors?: { type?: string }[] }).errors ?? []).some((e) => e?.type === 'RATE_LIMITED') } catch {}
  const empty = headers['x-ratelimit-remaining'] === '0'
  const blocked = typed || status === 429 || (status === 403 && (headers['retry-after'] !== undefined || empty || /rate limit/i.test(stdout))) || (status !== 200 && /rate limit/i.test(stderr))
  if (!blocked && !empty) return undefined
  const retry = Number(headers['retry-after'])
  const reset = Number(headers['x-ratelimit-reset']) * 1000
  const until = retry > 0 ? now + retry * 1000 : reset > now ? reset : undefined
  // A wrong clock or a bad header should not park the session for days.
  return { blocked, until: until === undefined ? undefined : Math.min(until, now + MAX_PARK_MS) }
}

// A gh spawn costs about 40 ms of CPU per poll; a request on a kept-alive connection costs a
// fraction. The token is read from gh and lives only in this closure: never stored, logged or
// put in an error. gh stays the fallback, for a host without fetch, no token, or a token GitHub refuses.
export function githubClient(run: Runner, fetcher: Fetcher | undefined, now: () => number = Date.now) {
  let token: Promise<string | null> | undefined
  let tokenAt = 0
  let noToken = false
  let directOffUntil = 0
  let parkedUntil = 0
  let parks = 0
  const readToken = () => {
    tokenAt = now()
    token = run(TOKEN_ARGV, { timeoutMs: 15_000 })
      .then((o) => (o.code === 0 && o.stdout.trim() ? o.stdout.trim() : null), () => null)
      .then((t) => ((noToken = !t), t))
    return token
  }
  // A timeout or a locked keyring at startup should not pin the session to gh.
  const currentToken = () => (!token || (noToken && now() - tokenAt >= TOKEN_RETRY_MS) ? readToken() : token)
  // Repos that got a 401 on the same token share one re-read.
  const reread = (used: Promise<string | null>) => (token === used ? readToken() : token!)
  type Answer = { status: number; headers: Record<string, string>; out: RunOut }
  const viaGh = async (query: string): Promise<Answer> => {
    const out = await run(['gh', 'api', 'graphql', '--input', '-'], { stdin: JSON.stringify({ query }) })
    return { status: out.code === 0 ? 200 : 0, headers: {}, out }
  }
  const direct = async (t: string, query: string): Promise<Answer> => {
    const res = await fetcher!(GRAPHQL_URL, { method: 'POST', headers: { Authorization: `bearer ${t}`, 'User-Agent': 'pullywog', 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) })
    // A redirect would carry the token to another place: gh answers instead.
    if (res.status >= 300 && res.status < 400) throw new Error(`HTTP ${res.status}`)
    let why = ''
    try { why = String((JSON.parse(res.text) as { message?: string }).message ?? '') } catch {}
    const stderr = res.ok ? (res.text.trim() ? '' : `HTTP ${res.status}`) : `HTTP ${res.status}${why ? `: ${why}` : ''}`
    // The shape gh gives, so one reader handles both: the body on stdout, the status on stderr.
    return { status: res.status, headers: res.headers ?? {}, out: { stdout: res.text, stderr, code: res.ok ? 0 : 1 } }
  }
  const send = async (query: string): Promise<Answer> => {
    if (!fetcher || now() < directOffUntil) return viaGh(query)
    const used = currentToken()
    const t = await used
    if (!t) return viaGh(query)
    try {
      const r = await direct(t, query)
      if (r.status !== 401) return r
      // A token refreshed or revoked since: gh has the current one.
      const next = await reread(used)
      const again = next && next !== t ? await direct(next, query) : undefined
      if (again && again.status !== 401) return again
      directOffUntil = now() + TOKEN_RETRY_MS
      return viaGh(query)
    } catch {
      return viaGh(query)
    }
  }
  const ask = async (query: string): Promise<RunOut> => {
    if (now() < parkedUntil) return { stdout: '', stderr: rateMessage(parkedUntil), code: 1, limited: parkedUntil }
    const r = await send(query)
    const limit = rateLimit(r.status, r.headers, r.out.stdout, r.out.stderr, now())
    if (!limit) {
      parks = 0
      return r.out
    }
    parkedUntil = limit.until ?? now() + Math.min(LIMIT_MS * 2 ** parks++, SLOW_MS)
    return limit.blocked ? { stdout: '', stderr: rateMessage(parkedUntil), code: 1, limited: parkedUntil } : { ...r.out, limited: parkedUntil }
  }
  return Object.assign(ask, { parkedUntil: () => (now() < parkedUntil ? parkedUntil : 0) })
}

// On a GitHub 5xx, gh prints the HTML error page on stdout and `HTTP 502` on stderr: name the
// failure from stderr and never show the page or the JSON parser's complaint about it.
export function readGh<T>(stdout: string, stderr: string, code: number): { body: T } | { error: string } {
  try {
    return { body: JSON.parse(stdout || '{}') as T }
  } catch {
    return { error: `GitHub sent no data (${stderr.trim().split('\n')[0] || `gh exited ${code}`})` }
  }
}
export const BATCH = 40
// A saved list goes once no session has used it for this long.
export const TRACKED_TTL_MS = 14 * 86_400_000

// `owner/repo#1234` or a GitHub pull or issue URL, as the Claude Code mod finds them; a `#` after a
// word character, `[`, `#` or `/` is a heading, an anchor or a link label. The pattern also matches a
// bare `#1234`, which only a PR title and /pullywog take: in a reply it is as often a forum post, a
// step or another project's number as a PR of this folder's repo.
const REF = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)|(?<![\w[#/])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g

export const keyFor = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`
export const label = (r: Ref) => (r.repo ? `${r.repo}#${r.number}` : `#${r.number}`)

// Code spans and blocks, and link labels and targets, hold no references to draw: blank them out
// with spaces, so offsets in the masked text match the original. A label stops at the next `[` and a target
// at the next `(`, so a reply full of `[` or `[](` takes linear time.
const mask = (md: string) => md.replace(/```[\s\S]*?```|`[^`\n]*`|\[[^[\]\n]*\]\([^()\n]*\)/g, (m) => ' '.repeat(m.length))

// `label`: the text of a markdown link to a PR or issue, which the chip shows as Claude wrote it.
export type Found = Ref & { start: number; end: number; url: boolean; label?: string }

const LINK = /\[([^[\]\n]+)\]\(https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/(\d+)(?:[/?#][^()\s]*)?\)/g

// `bare`: also a `#1234` that names no repo, for a PR title or what the user typed to /pullywog.
export function findRefs(md: string, bare = false): Found[] {
  const found: Found[] = []
  const code = md.replace(/```[\s\S]*?```|`[^`\n]*`/g, (m) => ' '.repeat(m.length))
  // The label as written: the masked text has blanks where it held a code span.
  for (const m of code.matchAll(LINK)) found.push({ repo: m[2]!, number: Number(m[3]), start: m.index!, end: m.index! + m[0].length, url: true, label: md.slice(m.index! + 1, m.index! + 1 + m[1]!.length) })
  for (const m of mask(md).matchAll(REF)) {
    const url = m[1] !== undefined
    if (!url && m[3] === undefined && !bare) continue
    found.push({ repo: url ? m[1]! : m[3] ?? null, number: Number(url ? m[2] : m[4]), start: m.index!, end: m.index! + m[0].length, url })
  }
  return found.sort((a, b) => a.start - b.start)
}

// The 16 palette slots, as the Claude Code mod draws them: a terminal theme recolors them.
export const SGR = { open: 32, merged: 35, closed: 31, draft: 90, warn: 33, link: 34, dim: 90, code: 36, black: 30, accent: 94 } as const
export type Tone = keyof typeof SGR
export const paint = (tone: Tone, text: string) => `\x1b[${SGR[tone]}m${text}\x1b[39m`
const STATE_TONE: Record<string, Tone> = { OPEN: 'open', DRAFT: 'draft', MERGED: 'merged', CLOSED: 'closed', COMPLETED: 'merged', NOT_PLANNED: 'draft' }
export const toneOf = (item: Item): Tone => STATE_TONE[item.state] ?? 'dim'
export const DOT = '⬤'

// Each reference gets a dot, as the Claude Code mod draws them: the state's color once GitHub
// answered, hollow while loading, a red x when the lookup failed. A URL reads `owner/repo#N`. The
// reference stays text, not a link: Pi opens a link on any click, and a plain click tracks the PR.
// One GitHub does not know, or in a folder without a repo, stays as written.
// `labelFor`: the text a markdown link draws, when the caller knows better than its label.
export function decorate(md: string, lookup: (r: Ref) => Entry | undefined, labelFor: (f: Found) => string | undefined = (f) => f.label): string {
  let out = ''
  let at = 0
  for (const f of findRefs(md)) {
    const entry = lookup(f)
    if (!entry || entry.missing) continue
    const item = entry.item
    // Gray when GitHub did not answer: a dot keeps the last state it knew, an x had none.
    const dot = entry.access ? paint('dim', '?') : item ? paint(entry.error ? 'dim' : toneOf(item), DOT) : paint('dim', entry.error ? 'x' : '○')
    const text = (f.label !== undefined ? labelFor(f) : undefined) ?? (f.url ? `${f.repo}#${f.number}` : md.slice(f.start, f.end))
    out += md.slice(at, f.start) + `${dot} ${paint('link', text)}`
    at = f.end
  }
  return out + md.slice(at)
}

// The reference a decorated reply shows at column `col` of a screen line: the dot, a space, then the
// reference. The dot tells a decorated reference from the same text in the editor or a code block.
// `links`: the labels of markdown links decorate drew, which name no repo or none at all.
export function refAt(line: string, col: number, links?: ReadonlyMap<string, Ref>): Ref | null {
  // One character per cell, so string offsets are columns.
  const text = plainCells(line).join('')
  // A word around the chip means it is not one: `fix #1` is a word ending in x, and `#1` is a
  // prefix of `#12`. Longer labels first, so `#12` wins over `#1` on the same cells.
  const word = (ch: string | undefined) => ch !== undefined && /\w/.test(ch)
  for (const [name, ref] of [...(links ?? [])].sort((a, b) => b[0].length - a[0].length)) {
    for (const dot of ['⬤', '○', 'x', '?']) {
      const chip = `${dot} ${name}`
      for (let i = text.indexOf(chip); i >= 0; i = text.indexOf(chip, i + 1)) {
        if (word(text[i - 1]) || (word(name[name.length - 1]) && word(text[i + chip.length]))) continue
        if (col >= i && col < i + chip.length) return ref
      }
    }
  }
  // Only a chip that names its repo: a bare #N is never drawn as one.
  for (const m of text.matchAll(/(?<!\w)(?:⬤|○|x|\?) ([\w.-]+\/[\w.-]+)#(\d+)\b/g)) {
    if (col >= m.index! && col < m.index! + m[0].length) return { repo: m[1]!, number: Number(m[2]) }
  }
  return null
}

// A screen line as one character per cell: escape sequences dropped, a wide character's second cell
// a space. Pi's screen lines carry SGR colors and OSC 8 links.
export function plainCells(line: string): string[] {
  const bare = line.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>]*[ -/]*[@-~]|\x1b[@-_]/g, '')
  const cells: string[] = []
  for (const ch of bare) {
    cells.push(ch)
    if (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]|[\u{1f300}-\u{1faff}]/u.test(ch)) cells.push(' ')
  }
  return cells
}

// The Claude Code mod's query: the band and the card need the same fields.
export const FIELDS = `
  __typename
  ... on PullRequest { number title url state isDraft author { login } additions deletions changedFiles reviewDecision mergeStateStatus createdAt updatedAt mergedAt closedAt headRefName baseRefName
    statusCheckRollup { contexts(first: 100) { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
      nodes { __typename ... on CheckRun { name conclusion detailsUrl } ... on StatusContext { context state targetUrl } } } }
    latestReviews(first: 20) { nodes { state author { login } } }
    reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
    reviewThreads(first: 100) { nodes { isResolved path line } } }
  ... on Issue { number title url state stateReason author { login } comments { totalCount } createdAt updatedAt closedAt }`

export function query(repo: string, numbers: number[]) {
  const [owner, name] = repo.split('/')
  return `query { viewer { login } rateLimit { remaining resetAt } repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${numbers.map((n) => `n${n}: issueOrPullRequest(number: ${n}) { ${FIELDS} }`).join('\n')} } }`
}

type Count = { state: string; count: number }
export type Raw = {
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
  comments?: { totalCount: number }
}

const OK = ['SUCCESS', 'NEUTRAL', 'SKIPPED']
const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']

export function ago(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.round(minutes / 60), 'hour'] : [Math.round(minutes / 1440), 'day']
  return n === 0 ? 'just now' : `${n} ${unit}${n === 1 ? '' : 's'} ago`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// `Nov 18`, as GitHub dates a card; the year only when it is not this one.
export function day(iso?: string) {
  if (!iso) return ''
  const d = new Date(iso)
  const year = d.getUTCFullYear() === new Date().getUTCFullYear() ? '' : `, ${d.getUTCFullYear()}`
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year}`
}

export function toItem(repo: string, raw: Raw): Item {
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
  const reviews = raw.latestReviews?.nodes ?? []
  const by = (s: string) => reviews.filter((r) => r.state === s).map((r) => r.author?.login ?? 'ghost')
  const state = raw.state === 'OPEN' && raw.isDraft ? 'DRAFT' : raw.state
  const when = state === 'MERGED' ? `merged ${ago(raw.mergedAt)}` : state === 'CLOSED' ? `closed ${ago(raw.closedAt)}` : `opened ${ago(raw.createdAt)}`
  return {
    kind: 'pr', number: raw.number, repo, title: raw.title, url: raw.url, state, author, when,
    created: raw.createdAt, updated: raw.updatedAt, head: raw.headRefName ?? undefined, base: raw.baseRefName ?? undefined,
    additions: raw.additions, deletions: raw.deletions, changedFiles: raw.changedFiles,
    review: raw.reviewDecision ?? undefined, mergeState: raw.mergeStateStatus ?? undefined,
    checks: { ok, failed, pending: Math.max(0, total - ok - failed), total },
    failing: (contexts?.nodes ?? []).filter((c) => FAILED.includes(c.conclusion ?? c.state ?? '')).map((c) => ({ name: c.name ?? c.context ?? '?', url: c.detailsUrl ?? c.targetUrl ?? undefined })),
    approvedBy: by('APPROVED'), changesBy: by('CHANGES_REQUESTED'),
    requested: (raw.reviewRequests?.nodes ?? []).flatMap((r) => r.requestedReviewer?.login ?? []),
    threads: (raw.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).map((t) => ({ path: t.path, line: t.line })),
  }
}

export type GqlError = { message: string; type?: string; path?: (string | number)[] }
export type Got = { number: number; item?: Item; missing?: true; error?: string }
// GitHub's answer for one repo's numbers. Only a NOT_FOUND on a number's own alias makes it no
// reference: a null from a timeout on a large statusCheckRollup, or SAML, is a failure to retry.
export function readAnswer(repo: string, numbers: number[], out: RunOut): { viewer?: string; quota?: Quota; got: Got[] } {
  const fail = (error: string) => ({ got: numbers.map((number) => ({ number, error })) })
  if (out.limited && out.code !== 0) return fail(out.stderr)
  const read = readGh<{ data?: { viewer?: { login: string } | null; rateLimit?: { remaining: number; resetAt: string } | null; repository?: Record<string, Raw | null> | null }; errors?: GqlError[] }>(out.stdout, out.stderr, out.code)
  if ('error' in read) return fail(read.error)
  const body = read.body
  const viewer = body.data?.viewer?.login
  const rl = body.data?.rateLimit
  const quota = rl ? { quota: { remaining: rl.remaining, resetAt: Date.parse(rl.resetAt) } } : {}
  const found = body.data?.repository
  const errors = body.errors ?? []
  if (!found) return { viewer, ...quota, ...fail(errors[0]?.message ?? `GitHub sent no data (${out.stderr.trim().split('\n')[0] || `gh exited ${out.code}`})`) }
  const notFound = new Set(errors.filter((e) => e.type === 'NOT_FOUND').map((e) => e.path?.[1]))
  return {
    viewer,
    ...quota,
    got: numbers.map((number): Got => {
      const raw = found[`n${number}`]
      if (raw) return { number, item: toItem(repo, raw) }
      if (notFound.has(`n${number}`)) return { number, missing: true }
      return { number, error: errors.find((e) => e.path?.[1] === `n${number}`)?.message ?? errors[0]?.message ?? `GitHub sent no data for #${number}` }
    }),
  }
}

// `2d`, `5h`, `20m`: how long ago, for a chip.
export function age(iso?: string, now = Date.now()) {
  if (!iso) return ''
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  return minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`
}

// The band's group: 0 needs you (your review is asked for, or your PR fails its checks or got
// changes requested), 1 waiting (open, or not loaded yet), 2 done (merged or closed).
export function groupOf(item: Item | undefined, viewer: string) {
  if (!item) return 1
  if (item.state !== 'OPEN' && item.state !== 'DRAFT') return 2
  if (!viewer) return 1
  if (item.requested?.includes(viewer)) return 0
  if (item.author === viewer && (item.checks?.failed || item.review === 'CHANGES_REQUESTED')) return 0
  return 1
}

// ---------- The tracked list ----------

const isTracked = (t: unknown): t is Tracked => !!t && typeof (t as Tracked).repo === 'string' && typeof (t as Tracked).number === 'number'
export const savedItems = (saved: unknown) => (Array.isArray((saved as SavedList | undefined)?.items) ? (saved as SavedList).items.filter(isTracked) : [])
export const sameList = (a: Tracked[], b: Tracked[]) => a.length === b.length && a.every((t, i) => keyFor(t.repo, t.number) === keyFor(b[i]!.repo, b[i]!.number))
export const withTracked = (items: Tracked[], t: Tracked) => (items.some((i) => keyFor(i.repo, i.number) === keyFor(t.repo, t.number)) ? items : [...items, t])
export const withoutTracked = (items: Tracked[], key: string) => items.filter((t) => keyFor(t.repo, t.number) !== key)

// The list's name in the store: one per GitHub repo, its worktrees and clones included, or per folder
// outside git; one per session when sharing is off.
export function listName(share: boolean, sessionId: string, repo: string | null, cwd: string) {
  if (!share) return `session.${sessionId}`
  return repo ? `repo.${repo}` : `dir.${cwd}`
}

// Lists no session has used for TRACKED_TTL_MS go.
export function pruned(lists: Record<string, SavedList>, keep: string, now = Date.now()) {
  return Object.fromEntries(Object.entries(lists).filter(([k, v]) => k === keep || (v && typeof v.at === 'number' && now - v.at <= TRACKED_TTL_MS)))
}

// ---------- The band ----------

export type Band = {
  tracked: Tracked[]
  lookup: (t: Tracked) => Entry | undefined
  viewer: string
  selected: string | null
  armed: string | null
  folded: boolean
  perRow: number
  // Keys are listed only while the band has the keyboard.
  focused: boolean
}
export type Style = { mark: (text: string) => string; bold: (text: string) => string }
// What a click at a row and column hits: the top line folds the band, a chip selects its PR.
export type Hit = { row: number; from: number; to: number; target: 'bar' | string }

// Design R1: the chips start one cell in, so the dot after the marker sits under the top line's first ┈.
export const INDENT = 1
// Shorter than this a title says too little to tell PRs apart: fewer chips go on a row instead.
const MIN_TITLE = 8

const cut = (s: string, n: number) => (n <= 0 ? '' : s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s)

// Lines are built as runs, not strings, so they can be measured and cut without parsing ANSI.
// `mark` takes the host's accent color.
export type Run = { text: string; tone?: Tone; bold?: boolean; mark?: boolean }
const cellsOf = (runs: Run[]) => runs.reduce((n, r) => n + r.text.length, 0)
const draw = (runs: Run[], s: Style) => runs.map((r) => {
  let text = r.tone ? paint(r.tone, r.text) : r.text
  if (r.mark) text = s.mark(text)
  return r.bold ? s.bold(text) : text
}).join('')

// Cut run by run, so a cut line keeps each part's color. Pi's main screen throws on a line wider
// than the terminal, so every band line goes through this last.
export function fit(runs: Run[], width: number): Run[] {
  const out: Run[] = []
  let left = Math.max(0, width)
  for (const r of runs) {
    if (left <= 0) break
    if (r.text.length <= left) { out.push(r); left -= r.text.length; continue }
    out.push({ ...r, text: cut(r.text, left) })
    break
  }
  return out
}

// The user merges their own PRs, so the hint is for those only. GitHub lets UNSTABLE merge too:
// its failing checks are not required, so it gets the hint in warn. A merged PR gets none: its
// dot already says merged. DIRTY: the branch conflicts with its base, so it cannot merge until
// the user resolves it.
export function mergeHint(item: Item, viewer: string): 'ready' | 'unstable' | 'conflicts' | undefined {
  if (item.kind !== 'pr' || !viewer || item.author !== viewer) return undefined
  if (item.state !== 'OPEN') return undefined
  if (item.mergeState === 'CLEAN' || item.mergeState === 'HAS_HOOKS') return 'ready'
  if (item.mergeState === 'DIRTY') return 'conflicts'
  return item.mergeState === 'UNSTABLE' ? 'unstable' : undefined
}
const HINT_TONE = { ready: 'open', unstable: 'warn', conflicts: 'closed' } as const
const HINT_MARK = { ready: ' ⇡', unstable: ' ⇡', conflicts: ' ⇞' } as const

function chipRuns(t: Tracked, entry: Entry | undefined, selected: boolean, room: number, viewer = ''): Run[] {
  const item = entry?.item
  const runs: Run[] = [selected ? { text: '▎', mark: true } : { text: ' ' }]
  if (!item) runs.push({ text: `${entry?.access ? '?' : entry?.error ? '×' : '○'} `, tone: 'dim' }, { text: `#${t.number}`, tone: 'link', bold: true })
  else runs.push({ text: entry?.access ? '? ' : `${DOT} `, tone: entry?.error || entry?.access ? 'dim' : toneOf(item) }, { text: `#${t.number}`, tone: 'link', bold: true }, { text: ` ${cut(item.title, room)}`, bold: selected })
  // After the title, so a cut title keeps it; its cells count in the chip's width.
  const hint = item && mergeHint(item, viewer)
  if (hint) runs.push({ text: HINT_MARK[hint], tone: HINT_TONE[hint], bold: true })
  return runs
}

// Text and cells together, so the band can pad chips to tight columns without measuring ANSI.
export function chip(t: Tracked, entry: Entry | undefined, selected: boolean, s: Style, room = Infinity, viewer = ''): { text: string; cells: number } {
  const runs = chipRuns(t, entry, selected, room, viewer)
  return { text: draw(runs, s), cells: cellsOf(runs) }
}

export function keysFor(b: Band): string[] {
  const picked = b.tracked.find((t) => keyFor(t.repo, t.number) === b.selected)
  if (!picked) return []
  const item = b.lookup(picked)?.item
  const keys: string[] = []
  if (item) {
    const isOpen = item.kind === 'pr' && (item.state === 'OPEN' || item.state === 'DRAFT')
    if (isOpen && item.author !== b.viewer) keys.push(b.armed === b.selected ? 'a press again to approve' : 'a approve', 'r request changes')
    if (runIds(item).length) keys.push('f re-run failed')
    keys.push('o open', 'c copy link')
  }
  keys.push('x remove', 'esc back')
  return keys
}

export const runIds = (item: Item) => [...new Set((item.failing ?? []).flatMap((f) => /\/actions\/runs\/(\d+)/.exec(f.url ?? '')?.[1] ?? []))]

// The tracked list in groups (needs you, waiting, done), the same order the band draws it in.
export function ordered(b: Pick<Band, 'tracked' | 'lookup' | 'viewer'>): Tracked[][] {
  const groups: Tracked[][] = [[], [], []]
  for (const t of b.tracked) groups[groupOf(b.lookup(t)?.item, b.viewer)]!.push(t)
  return groups
}

// Columns take only what their chips need, so short titles leave room for long ones; one title
// length for all keeps the cut even across the band.
export function columnsFor(chips: { cells: number; title: number }[][], room: number, min = MIN_TITLE): { widths: number[]; title: number } {
  const per = Math.max(0, ...chips.map((r) => r.length))
  const longest = Math.max(0, ...chips.flat().map((c) => c.title))
  const at = (cap: number) => Array.from({ length: per }, (_, i) => Math.max(0, ...chips.map((r) => (r[i] ? r[i]!.cells - r[i]!.title + Math.min(r[i]!.title, cap) : 0))) + (i < per - 1 ? 3 : 0))
  let cap = longest
  while (cap > min && at(cap).reduce((n, w) => n + w, 0) > room) cap--
  return { widths: at(cap), title: cap }
}

const fill = (n: number): Run => ({ text: '┈'.repeat(Math.max(0, n)), tone: 'dim' })

// Words when there is room, a count when there is not: the color says pass, fail or running either way.
export function checksWords(c?: Checks, short = false): Run | null {
  if (!c?.total) return null
  if (c.failed) return { text: short ? `✗ ${c.failed}/${c.total}` : `✗ ${c.failed} of ${c.total} checks failed`, tone: 'closed' }
  if (c.pending) return { text: short ? `◌ ${c.total - c.pending}/${c.total}` : '◌ checks running', tone: 'warn' }
  return { text: short ? `✓ ${c.ok}/${c.total}` : '✓ checks passed', tone: 'open' }
}

// The bottom line holds the selected PR's details and keys on one row, so selecting never moves
// the prompt; no line is wider than `width`, which Pi's main screen would refuse.
export function bandLines(b: Band, width: number, s: Style): { lines: string[]; hits: Hit[] } {
  if (!b.tracked.length) return { lines: [], hits: [] }
  const W = Math.max(0, width)
  const need = ordered(b)[0]!.length
  const toggle = b.folded ? ' [+]' : ' [-]'
  const head: Run[] = [{ text: '  ' }, { text: '┈┈ ', tone: 'dim' }, { text: 'tracked prs' }, { text: ` · ${b.tracked.length}`, tone: 'dim' }, ...(need ? [{ text: ` · ${need} need you`, tone: 'warn' as Tone }] : []), { text: ' ' }]
  const lines = ['', draw(fit([...head, fill(W - cellsOf(head) - toggle.length), { text: toggle, tone: 'dim' }], W), s)]
  const hits: Hit[] = [{ row: 1, from: 2, to: W, target: 'bar' }]
  if (b.folded) return { lines, hits }

  const flat = ordered(b).flat()
  // A narrow terminal or a high bandPerRow: fewer chips to a row until titles keep MIN_TITLE.
  let per = Math.max(1, b.perRow)
  let layout: { widths: number[]; title: number }
  let rows: Tracked[][]
  for (;;) {
    rows = []
    for (let i = 0; i < flat.length; i += per) rows.push(flat.slice(i, i + per))
    const sizes = rows.map((r) => r.map((t) => ({ cells: cellsOf(chipRuns(t, b.lookup(t), false, Infinity, b.viewer)), title: b.lookup(t)?.item?.title.length ?? 0 })))
    layout = columnsFor(sizes, W - INDENT, per > 1 ? MIN_TITLE : 1)
    if (per === 1 || layout.widths.reduce((n, w) => n + w, 0) <= W - INDENT) break
    per--
  }
  for (const r of rows) {
    let col = INDENT
    const runs: Run[] = [{ text: ' '.repeat(INDENT) }]
    r.forEach((t, i) => {
      const key = keyFor(t.repo, t.number)
      const c = chipRuns(t, b.lookup(t), b.selected === key, layout.title, b.viewer)
      hits.push({ row: lines.length, from: col, to: col + layout.widths[i]!, target: key })
      runs.push(...c, { text: i < r.length - 1 ? ' '.repeat(Math.max(0, layout.widths[i]! - cellsOf(c))) : '' })
      col += layout.widths[i]!
    })
    lines.push(draw(fit(runs, W), s))
  }
  lines.push(draw(fit([{ text: '  ' }, ...bottomRuns(b, W - 2)], W), s))
  return { lines, hits }
}

export function bottomLine(b: Band, width: number, s: Style): string {
  return draw(bottomRuns(b, width), s)
}

// Room goes first from the checks' words, then the author and age, then keys
// from the end; x and, while focused, esc go last, since they are how one gets out.
export function bottomRuns(b: Band, width: number): Run[] {
  const picked = b.tracked.find((t) => keyFor(t.repo, t.number) === b.selected)
  if (!picked) return [fill(width)]
  const item = b.lookup(picked)?.item
  const keys = keysFor(b).filter((k) => b.focused || k !== 'esc back').map((k) => ({ key: k.slice(0, k.indexOf(' ')), label: k.slice(k.indexOf(' ') + 1) }))
  const keysLength = () => keys.reduce((n, k, i) => n + (i ? 3 : 0) + k.key.length + 2 + k.label.length, 0)
  const num = `#${picked.number}`
  const words = item ? [item.author, age(item.created)].filter(Boolean).join(' · ') : ''
  const lead = 3 + num.length + 3
  const tail = 2
  let checks = item ? checksWords(item.checks) : null
  let room = width - lead - keysLength() - tail
  const detailOf = (w: string) => (w ? 1 + w.length : 0) + (checks ? (w ? 3 : 1) + checks.text.length : 0)
  if (checks && detailOf(words) > room) checks = checksWords(item!.checks, true)
  let shownWords = words
  if (detailOf(shownWords) > room) {
    const spare = room - 1 - (checks ? 3 + checks.text.length : 0)
    shownWords = spare >= 2 ? cut(words, spare) : ''
  }
  if (detailOf(shownWords) > room) checks = null
  const keep = new Set(['x', 'esc'])
  while (room < 0 && keys.length) {
    const i = keys.map((k) => keep.has(k.key)).lastIndexOf(false)
    keys.splice(i < 0 ? keys.length - 1 : i, 1)
    room = width - lead - keysLength() - tail
  }
  const detail: Run[] = []
  if (shownWords) detail.push({ text: ` ${shownWords}`, tone: 'dim' })
  if (checks) detail.push({ text: shownWords ? ' · ' : ' ', tone: 'dim' }, checks)
  const keyRuns: Run[] = keys.flatMap((k, i) => [...(i ? [{ text: ' · ', tone: 'dim' as Tone }] : []), { text: k.key, mark: true }, { text: `: ${k.label}`, tone: 'dim' as Tone }])
  const runs: Run[] = [{ text: '┈┈ ', tone: 'dim' }, { text: num, tone: 'link', bold: true }, ...detail, ...(keys.length ? [{ text: ' · ', tone: 'dim' as Tone }] : []), ...keyRuns, { text: ' ' }]
  return fit([...runs, fill(width - cellsOf(runs))], width)
}

// The chip one step from `selected` in the band's order: ↑ and ← go back, ↓, → and Tab forward.
export function step(b: Pick<Band, 'tracked' | 'lookup' | 'viewer' | 'selected'>, by: number): string | null {
  const flat = ordered(b).flat().map((t) => keyFor(t.repo, t.number))
  if (!flat.length) return null
  const at = b.selected ? flat.indexOf(b.selected) : -1
  if (at < 0) return flat[by > 0 ? 0 : flat.length - 1]!
  return flat[Math.max(0, Math.min(flat.length - 1, at + by))]!
}

// ---------- Copying a link as rich text ----------

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// The Windows clipboard's HTML format: a header of byte offsets around the fragment.
export function cfHtml(fragment: string) {
  const pre = '<html><body><!--StartFragment-->'
  const post = '<!--EndFragment--></body></html>'
  const bytes = (x: string) => Buffer.byteLength(x, 'utf8')
  const header = (a: number, b: number, c: number, d: number) =>
    `Version:0.9\r\nStartHTML:${String(a).padStart(10, '0')}\r\nEndHTML:${String(b).padStart(10, '0')}\r\nStartFragment:${String(c).padStart(10, '0')}\r\nEndFragment:${String(d).padStart(10, '0')}\r\n`
  const startHtml = bytes(header(0, 0, 0, 0))
  const startFragment = startHtml + bytes(pre)
  const endFragment = startFragment + bytes(fragment)
  const endHtml = endFragment + bytes(post)
  return header(startHtml, endHtml, startFragment, endFragment) + pre + fragment + post
}

// The title as the link, then `acme/shop#58`: what a chat shows when it takes rich text. The plain
// text names no repo on its first line, since the URL on the second names it.
export function linkFormats(item: Item) {
  const name = `${item.repo}#${item.number}`
  return { name, html: cfHtml(`<a href="${escapeHtml(item.url)}">${escapeHtml(item.title)}</a> ${escapeHtml(name)}`), text: `${item.title} (#${item.number})\n${item.url}` }
}

// ---------- /pullywog ----------

// What /pullywog track and untrack take: a reference as findRefs reads it, or a bare number.
export function parseRef(arg: string): Ref | null {
  const f = findRefs(arg.trim(), true)[0]
  if (f) return f.number > 0 ? { repo: f.repo, number: f.number } : null
  // GitHub numbers start at 1.
  const n = /^#?0*([1-9]\d*)$/.exec(arg.trim())
  return n ? { repo: null, number: Number(n[1]) } : null
}

// The soonest check of these repos, in ms from now; undefined when none is scheduled.
export function nextCheck(sched: Map<string, Sched>, repos: string[], now: number): number | undefined {
  const due = repos.flatMap((r) => {
    const s = sched.get(r.toLowerCase())
    return s && s.delay < Infinity ? [s.at + s.delay - now] : []
  })
  return due.length ? Math.max(0, Math.min(...due)) : undefined
}

// The labels of the markdown links drawn, to the reference each stands for, newest last. A label
// keeps the first reference it drew: another link with the same label (`this PR`, or `#12` of
// another repo) draws as `owner/repo#N`, so the pointer never reads one chip as the other's PR.
// The newest 500 stay: a long session draws many links, and the newest are the ones on screen.
export const LINKS_MAX = 500
export function claimLabel(links: Map<string, Ref>, f: Found): string {
  const label = f.label ?? `${f.repo}#${f.number}`
  const had = links.get(label)
  if (had && (had.repo?.toLowerCase() !== f.repo?.toLowerCase() || had.number !== f.number)) return `${f.repo}#${f.number}`
  links.delete(label)
  links.set(label, { repo: f.repo, number: f.number })
  if (links.size > LINKS_MAX) links.delete(links.keys().next().value!)
  return label
}

// Pi's before_agent_start: the note goes in as a prompt section of its own, which keeps Pi's prompt
// and other extensions' sections (a returned systemPrompt would replace them all). gh gets 2 s to
// name the folder's repo; the note goes without it after that.
export function noteHandler(askRepo: () => Promise<string | null | undefined>, waitMs = 2000) {
  return async (e: { systemPromptOptions: { sections?: Record<string, string> } }): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), waitMs) })
    const repo = await Promise.race([askRepo().catch(() => null), late])
    clearTimeout(timer)
    e.systemPromptOptions.sections ??= {}
    e.systemPromptOptions.sections.pullywog = modelNote(repo)
  }
}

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
  // An overdue check waits for a draw or the band's timer: no time to promise then.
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
    row('track', 'click a reference, or /pullywog track #1234 · untrack #1234'),
    ...(claude ? [] : [row('', '/pullywog track alone: pick one of this session\'s references')]),
    row('band', `${claude ? 'ctrl+x tab' : 'alt+a'}: focus · ↑ ↓ pick · esc back`),
    row('', 'a approve (twice) · r request changes · f re-run failed'),
    row('', "o open · c copy link · x remove · a and r: others' PRs"),
    row('fold', claude ? '[-] above the band, or ctrl+x ctrl+a' : 'click [-] or [+] at the end of the top line'),
    row('marks', `${p('open', '⬤')} open · ${p('draft', '⬤')} draft · ${p('merged', '⬤')} merged · ${p('closed', '⬤')} closed · ${p('dim', '○')} loading`),
    row('', `${p('dim', 'x')} failed (${p('dim', '×')} in the band) · ${p('dim', '?')} gh not set up`),
    row('', `${p('open', '⇡')} green: ready to merge · ${p('warn', '⇡')} yellow: optional checks fail`),
    row('', `${p('closed', '⇞')} red: merge conflicts · all three on your own open PRs only`),
    row('github', githubLine(g)),
  ]
}

// `/pullywog <sub> <rest>`: the one command both agents register.
type Sub = { sub: 'help' | 'track' | 'untrack'; rest: string } | { sub: 'unknown'; word: string }
const SUBS = ['help', 'track', 'untrack'] as const
const USAGE = '/pullywog help | track [#1234] | untrack #1234'
function parseCommand(args: string): Sub {
  const [word = '', ...rest] = args.trim().split(/\s+/)
  const sub = word.toLowerCase()
  if (!sub) return { sub: 'help', rest: '' }
  return (SUBS as readonly string[]).includes(sub) ? { sub: sub as 'help' | 'track' | 'untrack', rest: rest.join(' ') } : { sub: 'unknown', word }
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
export type { GithubState }
export { HELP_WIDTH, SUBS, USAGE, githubLine, helpLines, modelNote, parseCommand, unknownLine }
export type { Sub }
