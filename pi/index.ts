import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { copyToClipboard, getAgentDir, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent'
import { matchesKey, type Component, type TUI } from '@earendil-works/pi-tui'
import { CARD_WIDTH, accessCard, cardLines, errorCard } from './card.ts'
import { watchPointer } from './pointer.ts'
import {
  BATCH, bandLines, helpLines, claimLabel, noteHandler, nextCheck, parseCommand, parseRef, SUBS, unknownLine, classifyAccess, duePolls, MINE_MS, mineOf, type Quota, githubClient, globalAccess, isDue, nextSched, rateMessage, readAnswer, repoEntries, decorate, findRefs, keyFor, label, linkFormats, listName, pruned, query, refAt, runIds, sameList, savedItems, SLOW_MS, step, toAsk,
  withTracked, withoutTracked, type Band, type Entry, type Hit, type Ref, type SavedList, type Sched, type Style, type Tracked,
} from './prs.ts'

// The published version, beside this file in the package; none when it cannot be read.
const version = (() => {
  try {
    return String((JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown }).version ?? '') || undefined
  } catch {
    return undefined
  }
})()

// Another session may change a shared list: the band reads the file again this often.
const SHARED_READ_MS = 5_000
const FOCUS_KEY = 'alt+a'

type Settings = { cardStyle: 'card' | 'github'; trackedBand: boolean; perRow: number; share: boolean }
function readSettings(raw: unknown): Settings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const off = (v: unknown) => v === false || String(v).toLowerCase() === 'false'
  return {
    cardStyle: String(o.cardStyle ?? 'card').trim().toLowerCase() === 'github' ? 'github' : 'card',
    trackedBand: !off(o.trackedBand), perRow: Math.max(1, Math.min(6, Math.round(Number(o.bandPerRow) || 3))), share: !off(o.shareTracked),
  }
}

// The system's own handler opens a page, as Pi does for a link.
function openUrl(url: string) {
  const [cmd, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(cmd as string, args as string[], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => undefined).unref()
}

// Every Pi session's tracked lists, in one file as the Claude Code mod keeps them in its store.
type Store = { lists?: Record<string, SavedList> }
const storePath = () => join(getAgentDir(), 'pullywog.json')
function readStore(): Store {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as Store
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}
// A rename puts the whole file down at once: a session reading meanwhile sees the old one or the new one.
function writeStore(store: Store) {
  const tmp = `${storePath()}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(store))
  renameSync(tmp, storePath())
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

// Windows PowerShell 5.1 puts both formats on the clipboard in one data object: HTML for chats such
// as Teams, plain text for everything else. It reads them as JSON on stdin, so no quoting reaches a shell.
const CLIPBOARD_PS =
  "[Console]::InputEncoding=[Text.Encoding]::UTF8; $in=[Console]::In.ReadToEnd() | ConvertFrom-Json; " +
  'Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.DataObject; ' +
  "$d.SetData('HTML Format', $in.html); $d.SetData('UnicodeText', $in.text); " +
  '[System.Windows.Forms.Clipboard]::SetDataObject($d, $true)'

export default function pullywog(pi: ExtensionAPI) {
  let settings = readSettings(undefined)
  let ctx: ExtensionContext | undefined
  let tui: TUI | undefined
  let cwd = process.cwd()
  let sessionId = ''
  // The session folder's GitHub repo: undefined until asked, null when it has none.
  let cwdRepo: string | null | undefined
  let viewer = ''
  let quota: Quota | undefined
  const cache = new Map<string, Entry>()
  const queue = new Map<string, Set<number>>()
  let flushQueued = false
  // References in this session's replies, newest last, for /pullywog track's completions and picker.
  const seen = new Map<string, Ref>()
  // Link labels the transcript shows as references, to the PR or issue each links to.
  const links = new Map<string, Ref>()
  // Keys the transcript asked for before GitHub answered: the replies holding them draw again once it has.
  const asked = new Set<string>()
  // Each repo's schedule, by its lower-cased name: the band's timer and the transcript both obey it.
  const sched = new Map<string, Sched>()
  // Node's fetch keeps the connection to GitHub alive between polls. A redirect would carry the
  // token elsewhere, so it fails, and gh answers.
  const graphql = githubClient(run, typeof fetch === 'function'
    ? async (url, init) => {
      const res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) })
      return { status: res.status, ok: res.ok, text: await res.text(), headers: Object.fromEntries(res.headers) }
    }
    : undefined)

  let tracked: Tracked[] = []
  let listKey: string | null = null
  let selected: string | null = null
  // Approving is seen by others on GitHub: the first press arms it, the second sends it.
  let armed: string | null = null
  let folded = false
  // While the band has the keyboard it draws in the editor's place, and the widget draws nothing.
  let focused = false
  let timers: NodeJS.Timeout[] = []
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
    const numbers = toAsk(repoEntries(cache, repo), r.number, force, sched.get(repo.toLowerCase()), now, mineOf(viewer, tracked, quota, now))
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
      sched.set(repo.toLowerCase(), nextSched(sched.get(repo.toLowerCase()), repoEntries(cache, repo).map(([, e]) => e), failed, start, mineOf(viewer, tracked, quota, start)))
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
      quota = answer.quota ?? quota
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

  // ---------- The tracked list ----------

  async function loadList() {
    listKey = listName(settings.share, sessionId, settings.share ? await askRepo() : null, cwd)
    const store = readStore()
    tracked = savedItems(store.lists?.[listKey])
    writeStore({ ...store, lists: pruned(store.lists ?? {}, listKey) })
    for (const t of tracked) want(t)
    redraw()
  }

  // Applies one change to the list as the file holds it now, not to this session's copy: a copy
  // another session changed since would otherwise be written back whole, undoing that change.
  function change(edit: (items: Tracked[]) => Tracked[]) {
    tracked = edit(tracked)
    if (listKey) {
      const store = readStore()
      tracked = edit(savedItems(store.lists?.[listKey]))
      writeStore({ ...store, lists: { ...store.lists, [listKey]: { at: Date.now(), items: tracked } } })
    }
    if (selected && !tracked.some((t) => keyFor(t.repo, t.number) === selected)) selected = null
    redraw()
  }

  function reread() {
    if (!settings.share || !listKey) return
    const items = savedItems(readStore().lists?.[listKey])
    if (sameList(items, tracked)) return
    tracked = items
    if (selected && !tracked.some((t) => keyFor(t.repo, t.number) === selected)) selected = null
    for (const t of tracked) want(t)
    redraw()
  }

  // The tracked PR, or null when a bare number has no repo to belong to.
  async function track(r: Ref): Promise<Tracked | null> {
    const repo = r.repo ?? (await askRepo())
    if (!repo) {
      ctx?.ui.notify(`${label(r)} names no repo, and this folder has none`, 'warning')
      return null
    }
    const t = { repo, number: r.number }
    selected = keyFor(repo, r.number)
    change((items) => withTracked(items, t))
    want(t)
    return t
  }

  // ---------- Actions on the selected PR ----------

  async function act(argv: string[], done: string) {
    const out = await run(argv, { cwd, timeoutMs: 60_000 })
    ctx?.ui.notify(out.code === 0 ? done : `${argv.slice(0, 3).join(' ')} failed: ${out.stderr.trim().split('\n')[0] || `exit ${out.code}`}`, out.code === 0 ? 'info' : 'error')
  }

  async function copyLink(key: string) {
    const item = cache.get(key)?.item
    if (!item) return
    const { name, html, text } = linkFormats(item)
    if (process.platform === 'win32') {
      const out = await run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', CLIPBOARD_PS], { stdin: JSON.stringify({ html, text }), timeoutMs: 15_000 })
      if (out.code === 0) return ctx?.ui.notify(`copied ${name} as a link`, 'info')
    }
    await copyToClipboard(text)
    ctx?.ui.notify(`copied ${name} as plain text`, 'info')
  }

  // One key on the selected chip. Returns false for a key the band does not use.
  function press(data: string): boolean {
    const band = bandState()
    const move = (by: number) => { selected = step(band, by); armed = null; redraw() }
    if (matchesKey(data, 'up') || matchesKey(data, 'left') || matchesKey(data, 'shift+tab')) return move(-1), true
    if (matchesKey(data, 'down') || matchesKey(data, 'right') || matchesKey(data, 'tab')) return move(1), true
    const key = selected
    const item = key ? cache.get(key)?.item : undefined
    if (!key) return false
    if (data === 'x') return change((items) => withoutTracked(items, key)), true
    if (!item) return false
    const web = ['gh', item.kind === 'pr' ? 'pr' : 'issue', 'view', String(item.number), '--repo', item.repo, '--web']
    const refresh = () => want(item, true)
    const isOpen = item.kind === 'pr' && (item.state === 'OPEN' || item.state === 'DRAFT')
    if (data === 'a' && isOpen && item.author !== viewer) {
      if (armed !== key) return (armed = key), redraw(), true
      armed = null
      void act(['gh', 'pr', 'review', String(item.number), '--repo', item.repo, '--approve'], `approved #${item.number}`).then(refresh)
      return true
    }
    // A review that asks for changes needs a comment: it opens the PR in the browser.
    if (data === 'r' && isOpen && item.author !== viewer) return void act(web, `opened #${item.number} to request changes`), true
    if (data === 'f' && runIds(item).length) {
      void (async () => {
        for (const id of runIds(item)) await act(['gh', 'run', 'rerun', id, '--failed', '--repo', item.repo], `re-running the failed jobs of #${item.number}`)
        refresh()
      })()
      return true
    }
    if (data === 'o') return void act(web, `opened #${item.number}`), true
    if (data === 'c') return void copyLink(key), true
    return false
  }

  // ---------- Drawing ----------

  const bandState = (): Band => ({ tracked, lookup, viewer, selected, armed, folded, perRow: settings.perRow, focused })

  function bandComponent(style: Style, keyboard: boolean): Component {
    let hits: Hit[] = []
    return {
      render(width) {
        if (focused !== keyboard) return []
        const drawn = bandLines(bandState(), width, style)
        hits = drawn.hits
        return drawn.lines
      },
      handleMouse(e) {
        if (e.type !== 'press' || e.button !== 'left') return undefined
        const hit = hits.find((h) => h.row === e.y && e.x >= h.from && e.x < h.to)
        if (!hit) return undefined
        if (hit.target === 'bar') folded = !folded
        else { selected = hit.target; armed = null }
        redraw()
        return { handled: true }
      },
      invalidate() {},
    }
  }

  function showWidget(c: ExtensionContext) {
    if (c.mode !== 'tui') return
    if (!settings.trackedBand) return c.ui.setWidget('pullywog', undefined)
    c.ui.setWidget('pullywog', (t, theme) => {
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
          track: (r) => void track(r),
          open: (r) => {
            const repo = r.repo ?? cwdRepo
            if (repo) openUrl(lookup(r)?.item?.url ?? `https://github.com/${repo}/issues/${r.number}`)
          },
        })
      }
      return bandComponent({ mark: (s) => theme.fg('accent', s), bold: (s) => theme.bold(s) }, false)
    }, { placement: 'aboveEditor' })
  }

  // The keyboard path: the band takes the editor's place until Esc.
  async function focusBand(c: ExtensionContext) {
    if (c.mode !== 'tui' || !tracked.length) return
    focused = true
    selected ??= step(bandState(), 1)
    redraw()
    await c.ui.custom<void>((t, theme, _keys, done) => {
      const inner = bandComponent({ mark: (s) => theme.fg('accent', s), bold: (s) => theme.bold(s) }, true)
      return {
        ...inner,
        render: (width) => inner.render(width),
        handleInput(data) {
          if (matchesKey(data, 'escape') || !tracked.length) return done()
          if (press(data)) t.requestRender()
        },
      }
    })
    focused = false
    armed = null
    redraw()
  }

  // ---------- References in the transcript ----------

  // Pi draws the transcript itself: each known reference gets its state's dot and becomes a link.
  // A reference not loaded yet is asked for, and draws once Pi draws the message again.
  pi.registerMarkdownTransformer((md) => {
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

  function remember(text: string) {
    for (const f of findRefs(text)) {
      const k = label(f)
      seen.delete(k)
      seen.set(k, { repo: f.repo, number: f.number })
    }
  }
  const textOf = (message: unknown) => {
    const m = message as { role?: string; content?: unknown } | undefined
    if (m?.role !== 'assistant') return ''
    if (typeof m.content === 'string') return m.content
    return Array.isArray(m.content) ? m.content.flatMap((c: { type?: string; text?: string }) => (c?.type === 'text' && c.text ? [c.text] : [])).join('\n') : ''
  }

  pi.on('message_end', (e) => remember(textOf(e.message)))

  const completions = (prefix: string, refs: Ref[]) =>
    refs.map((r) => {
      const item = lookup(r)?.item
      return { value: label(r), label: label(r), description: item?.title }
    }).filter((c) => c.value.toLowerCase().includes(prefix.trim().replace(/^#/, '').toLowerCase()))

  async function trackSub(args: string, c: ExtensionContext) {
    let ref = parseRef(args)
    if (!ref && !args.trim()) {
      const options = [...seen.keys()].reverse()
      if (!options.length) return c.ui.notify('no PR references in this session yet: /pullywog track #1234', 'info')
      const pick = await c.ui.select('Track which?', options)
      ref = pick ? seen.get(pick) ?? null : null
    }
    if (!ref) return args.trim() ? c.ui.notify(`${args.trim()} is no PR reference`, 'warning') : undefined
    // A click tracks silently, as in Claude Code: the command says what it did, as Claude Code's does.
    const t = await track(ref)
    if (t) c.ui.notify(`tracking ${t.repo}#${t.number}`, 'info')
  }

  async function untrackSub(args: string, c: ExtensionContext) {
    const ref = parseRef(args)
    const repo = ref ? ref.repo ?? (await askRepo()) : null
    if (!ref || !repo) return c.ui.notify('/pullywog untrack owner/repo#1234', 'info')
    change((items) => withoutTracked(items, keyFor(repo, ref.number)))
    c.ui.notify(`stopped tracking ${repo}#${ref.number}`, 'info')
  }

  function showHelp(c: ExtensionContext) {
    // The repos the band polls or a reply named: the ones whose checks the help counts.
    const repos = [...new Set([...tracked.map((t) => t.repo), ...[...seen.values()].flatMap((r) => repoOf(r) ?? [])].map((r) => r.toLowerCase()))]
    const failed = [...cache.values()].filter((e) => e.error && !e.access).sort((a, b) => b.at - a.at)[0]
    // Only the band's timer asks on its own: a repo seen only in the transcript waits for a draw.
    const polled = [...new Set(tracked.map((t) => t.repo.toLowerCase()))]
    const lines = helpLines('pi', version, {
      access, limitedUntil: graphql.parkedUntil() || undefined, signedIn: !!viewer, failing: failed?.error, repos: repos.length, nextMs: nextCheck(sched, polled, Date.now()),
    })
    c.ui.notify(lines.join('\n'), 'info')
  }

  pi.registerCommand('pullywog', {
    description: 'pullywog: help, track a PR or issue in the band, or untrack it',
    // The subcommand first; after `track ` the session's references, after `untrack ` the tracked ones.
    getArgumentCompletions: (prefix) => {
      const space = prefix.search(/\s/)
      if (space < 0) return SUBS.filter((s) => s.startsWith(prefix.toLowerCase())).map((s) => ({ value: s === 'help' ? s : `${s} `, label: s }))
      const sub = prefix.slice(0, space).toLowerCase()
      const rest = prefix.slice(space).trimStart()
      const refs = sub === 'track' ? [...seen.values()].reverse() : sub === 'untrack' ? tracked.map((t) => ({ repo: t.repo, number: t.number })) : []
      return completions(rest, refs).map((c) => ({ ...c, value: `${sub} ${c.value}` }))
    },
    handler: async (args, c) => {
      ctx = c
      const p = parseCommand(args)
      if (p.sub === 'track') return trackSub(p.rest, c)
      if (p.sub === 'untrack') return untrackSub(p.rest, c)
      if (p.sub === 'unknown') return c.ui.notify(unknownLine(p.word), 'warning')
      showHelp(c)
    },
  })

  pi.registerShortcut(FOCUS_KEY, {
    description: 'Move to the tracked PRs: arrows pick one, a key acts on it',
    handler: (c) => focusBand(c),
  })

  pi.on('session_start', async (_e, c) => {
    ctx = c
    // A new or resumed session can run in another folder: its repo, and so its list, is asked again.
    if (c.cwd !== cwd) cwdRepo = undefined
    cwd = c.cwd
    sessionId = c.sessionManager.getSessionId()
    settings = readSettings((pi.getSettings() as Record<string, unknown>).pullywog)
    for (const entry of c.sessionManager.getEntries() as { type?: string; message?: unknown }[]) {
      if (entry.type === 'message') remember(textOf(entry.message))
    }
    showWidget(c)
    await loadList()
    timers.forEach(clearInterval)
    timers = [
      setInterval(reread, SHARED_READ_MS),
      setInterval(() => {
        for (const d of duePolls(tracked, lookup, sched, Date.now(), mineOf(viewer, tracked, quota, Date.now()))) d.numbers.forEach((number) => want({ repo: d.repo, number }))
        // Bare references wait for the folder's repo, which gh could not name while it was missing.
        if (access && cwdRepo === null) void askRepo()
      // MINE_MS: the busiest tier. A tick that finds no repo due sends nothing.
      }, MINE_MS),
    ]
  })

  // A bare #1234 gets no chip: ask the model to name the repo of each reference.
  pi.on('before_agent_start', noteHandler(askRepo))

  pi.on('session_shutdown', async () => {
    stopPointer?.()
    stopPointer = undefined
    pointerTui = undefined
    timers.forEach(clearInterval)
    timers = []
  })
}
