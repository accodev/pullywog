# pullywog

[![npm](https://img.shields.io/npm/v/@accodev/pullywog)](https://www.npmjs.com/package/@accodev/pullywog)
[![npm downloads](https://img.shields.io/npm/dm/@accodev/pullywog)](https://www.npmjs.com/package/@accodev/pullywog)
[![ci](https://github.com/accodev/pullywog/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/accodev/pullywog/actions/workflows/ci.yml)
[![e2e](https://github.com/accodev/pullywog/actions/workflows/e2e.yml/badge.svg?branch=main)](https://github.com/accodev/pullywog/actions/workflows/e2e.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/accodev/pullywog/badge)](https://scorecard.dev/viewer/?uri=github.com/accodev/pullywog)
[![license](https://img.shields.io/github/license/accodev/pullywog)](LICENSE)

pullywog turns GitHub pull request and issue references in your agent's replies into live chips. Claude Code and Pi show chips. [Codex](#codex) shows text cards after each reply.

![pullywog](https://raw.githubusercontent.com/accodev/pullywog/screenshots/reply.png)

## How it works

Every reference that names its repo gets a dot in the state's color: green open, gray draft, purple merged, red closed. That is `owner/repo#1234`, a GitHub pull request or issue link, or a markdown link to one such as `[#1234](https://github.com/owner/repo/pull/1234)`, which keeps its label. A bare `#1234` stays plain text, and so do the numbers in a table column, since a reply's `#1` is as often a forum post, a step or another project's PR.

pullywog asks the model to write references that way: a short note in the context of each conversation, in Claude Code and in Pi, names the format and, when gh knows it, the folder's GitHub repo.

Hover a reference to open its card. The card shows the state, title, author, size, checks, reviews and open threads, and Ctrl+click opens any link in it.

The details come from one GraphQL query per repo, sent straight to GitHub with the token `gh auth token --hostname github.com` gives (kept in memory only), or through `gh api graphql` when there is no token. pullywog asks again when a reply draws: every 10 seconds at most while a PR's checks run, its mergeability is unknown or a review is requested, with each answer that finds nothing changed doubling the wait up to 5 minutes; every 5 minutes once settled; never again once merged. Failed checks back off the same way. When GitHub reports a rate limit, pullywog sends nothing until the time GitHub gives (a minute when it gives none) and shows when it will try again.

## Tracking PRs: lilypad

pullywog 4.0.0 moved the band of tracked PRs to its own mod, [lilypad](https://github.com/accodev/lilypad): the PRs you follow above the prompt, with keys to approve, re-run failed checks, open or copy them, and a mark when your own PR can merge.

With both installed, a plain click on a reference tracks it in lilypad's band. Without lilypad a click does nothing, and Ctrl+click still opens GitHub.

For the band, install lilypad. In Claude Code:

```sh
claude plugin marketplace add accodev/lilypad
claude plugin install lilypad@lilypad
```

In Pi:

```sh
pi install npm:@accodev/lilypad
```

The two mods ask GitHub each on its own. 4.0.0 drops the tracked lists pullywog kept: track them again in lilypad.

## The card

`cardStyle` picks one of two layouts. `card` is the full card shown at the top. `github` follows GitHub's own hover card, with the branches and a footer for the review and the checks.

![The card in the github style](https://raw.githubusercontent.com/accodev/pullywog/screenshots/card-github.png)

## Install

pullywog needs the GitHub CLI, `gh`, signed in to an account that can read the repos:

1. Install gh: https://cli.github.com
2. Run: `gh auth login`

Until then, references show a gray `?`, and their hover card says which step is missing. pullywog picks up the change within 5 minutes, with no restart. A repo your account cannot see, or one whose org needs SSO, gets its own card: run `gh auth refresh`.

### Claude Code

```sh
claude plugin marketplace add accodev/pullywog
claude plugin install pullywog@pullywog
```

Run `/reload-plugins` to load it. It needs Claude Code 2.1.327 or later.

The cards need fullscreen rendering: run `/tui fullscreen` once. Without it the dots still show, but cards do not open.

### Pi

```sh
pi install npm:@accodev/pullywog
```

Run `/reload` to load it. In Pi's fullscreen mode it works as in Claude Code.

Pi's regular mode, tmux, Zellij and Screen send no mouse events. There the dots still show, but cards do not open.

### Codex

From the repository root, with Node.js 22.13 or newer and an authenticated GitHub CLI, run

```sh
codex plugin marketplace add "$PWD"
codex plugin add pullywog@pullywog
```

Start a new Codex session and review the hook in `/hooks`. The [Stop hook](https://learn.chatgpt.com/docs/hooks) sends up to three distinct references from the final reply to github.com through `gh`. Codex displays the cards together as a warning. Each repository lookup can take up to three seconds.

Codex exposes no transcript renderer or pointer events through these hooks. Cards are snapshots, with no inline chips, hover, lilypad clicks, or `/pullywog` command.

## Commands

Claude Code and Pi have one command, `/pullywog` or `/pullywog help`. It shows what the dots mean, and whether pullywog can read GitHub: signed in, signed out, gh missing or rate limited.

`/pullywog track` and `/pullywog untrack` went with the band to lilypad, as `/lilypad track` and `/lilypad untrack`. Before 2.0.0 they were `/track` and `/untrack`.

## Settings

| Option | Default | Effect |
|---|---|---|
| `cardStyle` | `card` | `card` or `github`, as shown above. |

In Claude Code, set them in `/plugin`, or from the shell:

```sh
echo '{"cardStyle": "github"}' | claude plugin configure pullywog@pullywog --values-stdin
```

In Pi, put them under a `pullywog` key in `settings.json`, for example `"pullywog": { "cardStyle": "github" }`.

## Development

The checks that CI runs on every push and pull request:

```sh
claude plugin validate .
claude plugin test .
npm ci
npm run typecheck:pi
npm run test:pi
```

The end-to-end tests drive real Claude Code, Codex and Pi sessions in a terminal. A fake model writes the replies, so they need no API key:

```sh
npm ci
npm run e2e:claude
npm run e2e:codex
npm run e2e:pi
```

Each screen is saved as text in `e2e-out/`. The Codex test uses Codex CLI 0.180.0 and a simulated GitHub CLI. CI runs all three suites for changes to any agent or the terminal tests.

The README images come from `scripts/screenshots.ts`, which draws them on made-up repos and people:

```sh
node --experimental-strip-types scripts/screenshots.ts out
```

The design notes are in `docs/handover.md`, the repo rules in `AGENTS.md`.
