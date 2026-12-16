// Drives a real Pi session with only the pullywog extension, then checks the help, the dots, the hover
// card, and that a click alone tracks nothing (the band is lilypad's).
// A fake model (model.ts) gives the reply through a custom provider, so no API key is needed. The
// references point at pullywog's own PRs, which `gh` reads. Run from the repo root after `npm ci` with
// `npm run e2e:pi`. Each screen is saved as text in e2e-out/. Exit code 0 means every check passed.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { baseEnv, checkGh, ghSpy, pathWithoutGh, SETUP_TITLE, REPO, report, ROOT, scratch, sleep, Terminal } from './kit.ts'
import { requests, startModel } from './model.ts'

const ROWS = 45, COLS = 140
const A = 30, B = 32 // merged PRs of pullywog that stay put

const link = (n: number) => `[#${n}](https://github.com/${REPO}/pull/${n})`
const model = await startModel({ PULLYWOG_E2E_REPLY: `PR ${link(A)} fixed issue ${link(B)}, see forum post #1.` }, 'model-pi.log')

// A fresh agent folder: the fake model as the only provider.
const agent = scratch('pi')
writeFileSync(join(agent, 'models.json'), JSON.stringify({
  providers: { fake: { baseUrl: model, api: 'anthropic-messages', apiKey: 'fake', models: [{ id: 'fake-model' }] } },
}))
// radiusIntroShown: Pi 1.9 plays a Radius intro on the first fullscreen start, and its
// sign-in prompt takes the keys the run sends.
writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fake', defaultModel: 'fake-model', tuiMode: 'fullscreen', radiusIntroShown: true }))
const env = { ...baseEnv(), PI_CODING_AGENT_DIR: agent }

// npm run puts the repo's node_modules/.bin first in PATH, so a bare `pi` runs the devDependency.
// CI sets E2E_PI to the build pinned in .github/tools/test, which a Dependabot bump leaves alone.
const spy = ghSpy(env, 'pi-')
const term = new Terminal([process.env.E2E_PI ?? 'pi', '-ne', '-e', join(ROOT, 'pi', 'index.ts'), '--no-session'], ROOT, spy.env, ROWS, COLS, 'pi-')
const checks: Record<string, boolean> = {}

// The first Enter takes the completion menu's entry, the second runs the command. With no menu the
// first runs it, and the second sends an empty editor, which Pi ignores.
async function command(text: string): Promise<void> {
  await term.send(text)
  await sleep(500)
  term.write('\r')
  await sleep(500)
  term.write('\r')
  await sleep(1000)
}

try {
  await sleep(8000)
  await command('/pullywog track')
  checks['/pullywog track is gone'] = await term.wait(t => t.includes('unknown: track · /pullywog help'), 20, 'unknown')

  await term.send('PULLYWOG_E2E_REPLY')
  await sleep(500)
  term.write('\r')
  checks['dots'] = await term.wait(t => t.split('\n').some(l => l.includes(`⬤ #${A}`) && l.includes(`⬤ #${B}`) && l.includes('fixed')), 60, 'dots')
  term.dump('reply')
  // A bare number names no repo: no dot.
  checks['bare #N stays text'] = term.find('see forum post #1.') !== null && term.find('⬤ #1.') === null
  checks['model asked for references that name their repo'] = requests.some(r => r.includes('a bare #1234 stays plain text') && r.includes(`This folder's GitHub repo is ${REPO}.`))
  const at = term.find(`⬤ #${B}`)
  if (at) {
    const x = at[0] + 3, y = at[1]
    term.write(`\x1b[<35;${x};${y}M`) // the pointer rests on #B
    checks['hover card'] = await term.wait(t => t.includes(`github.com/${REPO}/pull/${B}`), 20, 'hover')
    term.write(`\x1b[<35;${x};${Math.max(1, y - 30)}M`)
    checks['card closes'] = await term.wait(t => !t.includes(`github.com/${REPO}/pull/${B}`), 10, 'unhover')
    // A plain click hands the reference to lilypad, which this session does not load: nothing shows.
    term.write(`\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`)
    await sleep(2000)
    term.dump('click')
    checks['a click alone tracks nothing'] = !term.text().includes('tracked prs') && term.find(`⬤ #${B}`) !== null
  } else {
    checks['hover card'] = false
  }

  // The help, after the reply: its github line counts the repo the reply named.
  await command('/pullywog help')
  checks['/pullywog help'] = await term.wait(t => /pullywog \d+\.\d+\.\d+ · GitHub PRs in the transcript/.test(t) && t.includes("click a reference: tracks it in lilypad's band") && !t.includes('alt+a: focus') && /github +signed in · \d+ repos? *$/m.test(t), 20, 'help')
  term.dump('help')
  // Each mark in its state's palette color: green open, gray draft, magenta merged, red closed.
  const marks = term.find('marks       ⬤')
  const fgs = marks ? [12, 21, 31, 42].map((dx) => term.cell(marks[0] - 1 + dx, marks[1] - 1).fg) : []
  checks['/pullywog marks in state colors'] = fgs.join() === 'p2,p8,p5,p1'
} finally {
  await term.stop()
}

checkGh(checks, spy.calls())

// Without gh: each reference draws a gray ? and its card says how to set gh up.
const noGh = pathWithoutGh(env)
if (noGh) {
  const bare = new Terminal([process.env.E2E_PI ?? 'pi', '-ne', '-e', join(ROOT, 'pi', 'index.ts'), '--no-session'], ROOT, { ...env, PATH: noGh }, ROWS, COLS, 'pi-no-gh-')
  try {
    await sleep(8000)
    await bare.send('PULLYWOG_E2E_REPLY')
    await sleep(500)
    bare.write('\r')
    checks['no gh: gray ? on references'] = await bare.wait(t => t.includes(`? #${A}`), 60, 'marks')
    const at = bare.find(`? #${A}`)
    if (at) {
      bare.write(`\x1b[<35;${at[0] + 3};${at[1]}M`)
      checks['no gh: setup card'] = await bare.wait(t => t.includes(SETUP_TITLE) && t.includes('1. Install gh: https://cli.github.com')
        && t.includes('2. Run: gh auth login') && t.includes('Picked up within 5 minutes, no restart.'), 15, 'card')
    } else checks['no gh: setup card'] = false
  } finally {
    await bare.stop()
  }
}
report(checks)
