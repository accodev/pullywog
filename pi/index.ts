import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { TUI } from '@earendil-works/pi-tui'
import { CARD_WIDTH, accessCard, cardLines, errorCard } from './card.ts'
import { watchPointer } from './pointer.ts'
import {
  BATCH, helpLines, claimLabel, noteHandler, parseCommand, SUBS, unknownLine, classifyAccess, githubClient, globalAccess, nextSched, rateMessage, readAnswer, repoEntries, decorate, findRefs, keyFor, query, SLOW_MS, toAsk,
  type Entry, type Ref, type Sched,
} from './prs.ts'

// The published version, beside this file in the package; none when it cannot be read.
const version = (() => {
  try {
    return String((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }).version ?? '') || undefined
  } catch {
    return undefined
  }
})()

// What a plain click on a reference sends on Pi's event bus. lilypad listens and adds the PR or
// issue to its band; without lilypad nobody hears it, and the click does nothing.
export const TRACK_EVENT = 'pullywog:track'

type Settings = { cardStyle: 'card' | 'github' }
function readSettings(raw: unknown): Settings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return { cardStyle: String(o.cardStyle ?? 'card').trim().toLowerCase() === 'github' ? 'github' : 'card' }
}

// The system's own handler opens a page, as Pi does for a link.
function openUrl(url: string) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => undefined).unref()
}

type Run = { code: number; stdout: string; stderr: string }
function run(argv: string[], options: { cwd?: string; stdin?: string; timeoutMs?: number } = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: options.cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 20_000)
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(err) }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }) })
    child.stdin.end(options.stdin ?? '')
  })
}

export default function pullywog(pi: ExtensionAPI) {
  let settings = readSettings(undefined)
  let ctx: ExtensionContext | undefined
  let tui: TUI | undefined
  let cwd = process.cwd()
  // The session folder's GitHub repo: undefined until asked, null when it has none.
  let cwdRepo: string | null | undefined
  let viewer = ''
  const cache = new Map<string, Entry>()
  const queue = new Map<string, Set<number>>()
  let flushQueued = false
  // Link labels the transcript shows as references, to the PR or issue each links to.
  const links = new Map<string, Ref>()
  // Keys the transcript asked for before GitHub answered: the replies holding them draw again once it has.
  const asked = new Set<string>()
  // Each repo's schedule, by its lower-cased name: every draw of the transcript obeys it.
  const sched = new Map<string, Sched>()
  // Node's fetch keeps the connection to GitHub alive between polls. A redirect would carry the
  // token elsewhere, so it fails, and gh answers.
  const graphql = githubClient(run, typeof fetch === 'function'
    ? async (url, init) => {
      const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) })
      return { status: res.status, ok: res.ok, text: await res.text(), headers: Object.fromEntries(res.headers) }
    }
    : undefined)

  // The stdin reader for hover and click on references, one per TUI.
  let pointerTui: TUI | undefined
  let stopPointer: (() => void) | undefined

  // No gh, or not signed in: every reference draws the setup card until a query gets through.
  let access: 'no-gh' | 'signed-out' | undefined
  // When asking for the folder's repo last failed for that reason: it is asked again after SLOW_MS.
  let repoFailedAt = 0

  const redraw = () => tui?.requestRender()
  // Pi keeps each message's drawn lines: a change of access redraws them all.
  const setAccess = (a: typeof access) => {
    if (a === access) return
    access = a
    // A bare #123 needs the folder's repo, which gh could not name before.
    if (!a && cwdRepo === null && repoFailedAt) { cwdRepo = undefined; repoFailedAt = 0 }
    // Other repos failed for the same reason: they are due again now, not in 5 minutes.
    if (!a) for (const [k, e] of cache) {
      if (!globalAccess(e.access)) continue
      cache.set(k, { ...e, access: undefined })
      sched.delete(k.slice(0, k.lastIndexOf('#')))
    }
    tui?.invalidate()
    redraw()
  }
  const repoOf = (r: Ref) => r.repo ?? cwdRepo
  const lookup = (r: Ref): Entry | undefined => {
    const repo = repoOf(r)
    const e = repo ? cache.get(keyFor(repo, r.number)) : undefined
    return access ? { at: 0, loading: false, ...e, access } : e
  }

  function askRepo() {
    if (cwdRepo === null && access && Date.now() - repoFailedAt >= SLOW_MS) cwdRepo = undefined
    if (cwdRepo !== undefined) return Promise.resolve(cwdRepo)
    return run(['gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { cwd, timeoutMs: 15_000 }).then((out) => {
      cwdRepo = out.code === 0 && out.stdout.trim() ? out.stdout.trim() : null
      const a = classifyAccess(out)
      if (globalAccess(a)) { repoFailedAt = Date.now(); setAccess(a) }
      redraw()
      return cwdRepo
    })
  }

  function want(r: Ref, force = false) {
    const repo = repoOf(r)
    if (repo === undefined) return void askRepo().then(() => want(r, force))
    if (repo === null) return
    const key = keyFor(repo, r.number)
    const hit = cache.get(key)
    if (hit?.loading) return
    const now = Date.now()
    const parked = graphql.parkedUntil()
    if (parked) {
      if (!hit) cache.set(key, { at: now, loading: false, error: rateMessage(parked) })
      return
    }
    const numbers = toAsk(repoEntries(cache, repo), r.number, force, sched.get(repo.toLowerCase()), now)
    if (!numbers.length) return
    for (const n of numbers) cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at: now, loading: true })
    const queued = queue.get(repo) ?? new Set<number>()
    numbers.forEach((n) => queued.add(n))
    queue.set(repo, queued)
    if (flushQueued) return
    flushQueued = true
    // Every reference asked for in one pass goes out as one query per repo.
    queueMicrotask(() => void flush())
  }

  async function flush() {
    flushQueued = false
    const jobs = [...queue].flatMap(([repo, numbers]) => {
      const all = [...numbers]
      const chunks: { repo: string; numbers: number[] }[] = []
      for (let i = 0; i < all.length; i += BATCH) chunks.push({ repo, numbers: all.slice(i, i + BATCH) })
      return chunks
    })
    queue.clear()
    const start = Date.now()
    const clean = await Promise.all(jobs.map((j) => fetchChunk(j.repo, j.numbers, start)))
    for (const repo of new Set(jobs.map((j) => j.repo))) {
      const failed = jobs.some((j, i) => j.repo === repo && !clean[i])
      sched.set(repo.toLowerCase(), nextSched(sched.get(repo.toLowerCase()), repoEntries(cache, repo).map(([, e]) => e), failed, start))
    }
    const answered = jobs.some((j) => j.numbers.some((n) => asked.delete(keyFor(j.repo, n))))
    // Pi keeps each message's drawn lines: invalidating them runs the transformer again.
    if (answered) tui?.invalidate()
    tui?.requestRender(answered)
  }

  // Whether every number got an answer: a failure backs the repo off.
  // `at`: when the query went, the time the repo's schedule counts from too, so a number of the
  // busiest delay is due on the same turn as its repo.
  async function fetchChunk(repo: string, numbers: number[], at: number): Promise<boolean> {
    // A failure keeps the last good answer on the chip and the card, and only marks it for a retry.
    const fail = (n: number, error: string) => cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: false, error })
    try {
      // On the gh fallback the query goes in on stdin: a batch of 40 passes Windows' 32,767-character command line.
      const out = await graphql(query(repo, numbers))
      // A rate-limit park is GitHub asking for patience, not a setup step: it keeps its own message.
      const a = out.limited ? undefined : classifyAccess(out)
      if (a) {
        if (globalAccess(a)) setAccess(a)
        for (const n of numbers) cache.set(keyFor(repo, n), { ...cache.get(keyFor(repo, n)), at, loading: false, error: undefined, access: a })
        // Not a failure to back off from: the entries' own delay holds the repo at 5 minutes.
        return true
      }
      const answer = readAnswer(repo, numbers, out)
      viewer = answer.viewer ?? viewer
      if (answer.got.some((g) => !g.error)) setAccess(undefined)
      for (const g of answer.got) {
        if (g.error) fail(g.number, g.error)
        else cache.set(keyFor(repo, g.number), g.item ? { at, loading: false, item: g.item } : { at, loading: false, missing: true })
      }
      return answer.got.every((g) => !g.error)
    } catch (err) {
      numbers.forEach((n) => fail(n, String(err)))
      return false
    }
  }

  // ---------- Handing a click to lilypad ----------

  async function handOff(r: Ref) {
    const repo = r.repo ?? (await askRepo())
    if (repo) pi.events.emit(TRACK_EVENT, { repo, number: r.number })
  }

  // No band of its own: the widget draws nothing and is there for the TUI, which the pointer reader needs.
  function showWidget(c: ExtensionContext) {
    if (c.mode !== 'tui') return
    c.ui.setWidget('pullywog', (t) => {
      tui = t
      if (pointerTui !== t) {
        stopPointer?.()
        pointerTui = t
        stopPointer = watchPointer(t, {
          width: CARD_WIDTH,
          cardFor: (r) => {
            const entry = lookup(r)
            if (entry?.access) return accessCard(entry.access, repoOf(r) ?? 'this repo')
            return entry?.item ? cardLines(entry.item, settings.cardStyle, viewer) : entry?.error ? errorCard(entry.error) : undefined
          },
          links,
          want: (r) => want(r),
          track: (r) => void handOff(r),
          open: (r) => {
            const repo = r.repo ?? cwdRepo
            if (repo) openUrl(lookup(r)?.item?.url ?? `https://github.com/${repo}/issues/${r.number}`)
          },
        })
      }
      return { render: () => [], invalidate() {} }
    }, { placement: 'aboveEditor' })
  }

  // ---------- References in the transcript ----------

  // Pi draws the transcript itself: each known reference gets its state's dot and becomes a link.
  // A reference not loaded yet is asked for, and draws once Pi draws the message again.
  pi.registerMarkdownTransformer((md) => {
    // Bare references wait for the folder's repo, which gh could not name while it was missing.
    if (access && cwdRepo === null) void askRepo()
    for (const f of findRefs(md)) {
      const repo = repoOf(f)
      if (repo === undefined) {
        void askRepo().then((r) => r && (asked.add(keyFor(r, f.number)), want(f)))
        continue
      }
      if (repo && !cache.get(keyFor(repo, f.number))?.item) asked.add(keyFor(repo, f.number))
      want(f)
    }
    return decorate(md, lookup, (f) => claimLabel(links, f))
  }, { messageTypes: ['assistant'] })

  function showHelp(c: ExtensionContext) {
    // The repos a reply named: the ones whose checks the help counts.
    const repos = new Set([...cache.keys()].map((k) => k.slice(0, k.lastIndexOf('#'))))
    const failed = [...cache.values()].filter((e) => e.error && !e.access).sort((a, b) => b.at - a.at)[0]
    // Nothing polls on its own: a repo waits for a draw, so the line promises no next check.
    const lines = helpLines('pi', version, { access, limitedUntil: graphql.parkedUntil() || undefined, signedIn: !!viewer, failing: failed?.error, repos: repos.size })
    c.ui.notify(lines.join('\n'), 'info')
  }

  pi.registerCommand('pullywog', {
    description: 'pullywog: help',
    getArgumentCompletions: (prefix) => SUBS.filter((s) => s.startsWith(prefix.trim().toLowerCase())).map((s) => ({ value: s, label: s })),
    handler: async (args, c) => {
      ctx = c
      const p = parseCommand(args)
      if (p.sub === 'unknown') return c.ui.notify(unknownLine(p.word), 'warning')
      showHelp(c)
    },
  })

  pi.on('session_start', async (_e, c) => {
    ctx = c
    // A new or resumed session can run in another folder: its repo is asked again.
    if (c.cwd !== cwd) cwdRepo = undefined
    cwd = c.cwd
    settings = readSettings((pi.getSettings() as Record<string, unknown>).pullywog)
    showWidget(c)
  })

  // A bare #1234 gets no chip: ask the model to name the repo of each reference.
  pi.on('before_agent_start', noteHandler(askRepo))

  pi.on('session_shutdown', async () => {
    stopPointer?.()
    stopPointer = undefined
    pointerTui = undefined
  })
}
