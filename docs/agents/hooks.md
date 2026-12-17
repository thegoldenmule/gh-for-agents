# Steering Claude Code toward ghx

The steering kit is opt-in. It has two parts that work separately or together:

1. **`ghx hook claude-pretooluse`, a PreToolUse hook.** It does three things:
   - It places `ghx ci wait` and `ghx pr land`, in any repo. The main thread's go to the background; a subagent's run in the foreground with `--foreground`, which returns within 9 minutes.
   - In a repo that has `.github/ghx.json`, it denies a raw gh write that ghx wraps, in every mode, including forms with `-R`/`--repo` that deny rules can't match. It also denies any gh call with `--allow-escape-sequences`, in every mode.
   - In such a repo, it suggests the ghx replacement when an agent reaches for a raw gh read or polls CI in a loop.

   Elsewhere it says nothing about gh. Read suggestions are denied by default, so the agent gets the replacement and runs it without stopping for you. The hook fails open, except that an internal error denies a command that could name gh.
2. **`permissions.deny` rules for raw gh writes.** These are a hard block with no code: Claude Code refuses the call before it runs. Writes have to go through ghx, which checks repo policy, validates input and pins the head SHA.

**Enforcement is per repo.** A repo opts in by having `.github/ghx.json` (`ghx init` writes it). The hook checks for it on every call; deny rules can't. A `permissions.deny` rule has no condition: in `~/.claude/settings.json` it would block `gh pr merge` in every repo, configured or not. So `ghx install` at user scope (the default) installs only the hook and the CLAUDE.md block, and enforcement follows the repo. `--scope project` installs into one repo, where the deny rules are safe to add, and adds them too.

## Install

`ghx` ships as a standalone binary for macOS and Linux (x64 and arm64) on [GitHub Releases](https://github.com/thegoldenmule/gh-for-agents/releases), and as the npm package `@thegoldenmule/ghx` for Node.js 24 or later (and Windows, which has no binary). `ghx install` writes the hook (and, at project scope, the deny rules), plus the [CLAUDE.md snippet](claude-md-snippet.md), into your Claude Code settings. Install the binary into `~/.local/bin`, look at what `ghx install` would change, then apply it:

```sh
curl -fsSL https://github.com/thegoldenmule/gh-for-agents/releases/latest/download/install.sh | sh
ghx install --dry-run   # unified diffs of each file; writes nothing
ghx install             # apply them
ghx doctor              # the install field shows what is installed
```

Upgrade by running the one-liner again: it replaces `~/.local/bin/ghx` in place, so the hook's path still holds. Uninstall with `ghx uninstall && rm ~/.local/bin/ghx`. With npm, install with `npm i -g https://github.com/thegoldenmule/gh-for-agents/releases/latest/download/ghx.tgz` (or `npm i -g @thegoldenmule/ghx` once it is on the registry, or `npx @thegoldenmule/ghx install`), upgrade by installing again, and uninstall with `ghx uninstall && npm rm -g @thegoldenmule/ghx`. To develop ghx itself, clone the repository, run `pnpm install`, and use `node bin/ghx.js` in place of `ghx`; an install from the checkout points the hook at the checkout.

- **From npx.** The npx cache is no place for a hook: npm prunes it, and running the hook through `npx` would cost about half a second per tool call and fail offline. So when `ghx install` runs from the npx cache (or under `npx`/`npm exec`), it first runs `npm i -g @thegoldenmule/ghx@<its own version>`, then runs `$(npm prefix -g)/bin/ghx install` with the same flags, and returns that output with a `handoff` field (the install command, the prefix, the global `ghx` and its arguments). The hook and any `--bin-dir` link then point at the global install. `--dry-run` runs only `npm prefix -g` and reports that plan. If npm can't write to its global prefix (`EACCES`), it stops with `INSTALL_NOT_WRITABLE`: use a Node.js you own (nvm or fnm), or run `npm i -g` yourself. Without npm it stops with `ENV_NPM_MISSING`, and other npm failures are `INSTALL_GLOBAL_FAILED` with npm's output in `details`. `--no-global` refuses to install from the npx cache at all, and says why.

- **Where.** The default `--scope user` edits `settings.json` and `CLAUDE.md` in `$CLAUDE_CONFIG_DIR`, or in `~/.claude` when that is unset. `--scope project` edits `.claude/settings.local.json` and `CLAUDE.md` at the repository root. It uses `settings.local.json`, Claude Code's per-machine, uncommitted settings file, because the hook command holds this machine's paths. If git doesn't ignore that file, the output warns `SETTINGS_LOCAL_NOT_IGNORED`; add `.claude/settings.local.json` to `.gitignore` yourself, since ghx won't edit it. `ghx doctor` reads both `.claude/settings.local.json` and, in case you installed by hand, `.claude/settings.json`, under `install.project.shared`.
- **What.** It adds one PreToolUse entry for the hook, and replaces it on a re-install instead of adding another. At project scope it also merges the deny rules below into `permissions.deny`, skipping rules already there. At user scope it adds none, and a re-install removes the deny rules an earlier ghx install added there (warning `INSTALL_DENY_REMOVED`), never ones you added yourself. `ghx doctor` matches this: `install.project.deny` has `expected: true` and lists any `missing` rules, while `install.user.deny` has `expected: false`, the ghx-shaped rules `present` anyway, and `ghxAdded`, the ones an earlier ghx install left; it warns `INSTALL_DENY_LEGACY` only for those. It puts the snippet at the end of `CLAUDE.md` between `<!-- ghx:begin -->` and `<!-- ghx:end -->`, and replaces that block on a re-install. Every other setting stays as it was.
- **The hook runs by absolute path.** For the binary, its command is the installed `ghx` itself, such as `'/home/you/.local/bin/ghx' hook claude-pretooluse`. For an npm install or a checkout, it is this machine's `node` and that ghx's `bin/ghx.js`, both quoted, such as `'/usr/local/bin/node' '/usr/local/lib/node_modules/@thegoldenmule/ghx/bin/ghx.js' hook claude-pretooluse`. It doesn't depend on the `PATH` Claude Code gives hooks. If you remove that ghx or that node, `ghx doctor` warns `INSTALL_HOOK_STALE`; run `ghx install` again. If the hook still runs but runs another ghx version than the one running `ghx doctor` (for the binary, what `'<binary>' version` prints; for npm, the `package.json` beside the hook's `bin/ghx.js`), doctor warns `INSTALL_HOOK_VERSION_MISMATCH`; if it runs another `node`, it warns `INSTALL_HOOK_NODE_MISMATCH`; if it runs the other kind of install (a `'<binary>' hook claude-pretooluse` hook seen from an npm ghx, or a node hook seen from the binary), it warns `INSTALL_HOOK_OTHER_INSTALL`. These happen after an upgrade, a Node switch or a move between npm and the binary: run `ghx install` again with the ghx (and node) you mean to keep, and remove the other ghx if you no longer use it. `install.<scope>.hook.version`, `.binary` and `.node` show what the hook runs. Because of those paths, `--scope project` writes the uncommitted `settings.local.json`; don't copy the hook into a shared `settings.json`.
- **Safe to re-run.** It refuses a settings file that isn't valid JSON (`INSTALL_SETTINGS_INVALID`) and changes nothing. It checks that it can write every file, directory and backup before writing any, and refuses a read-only file or directory (`INSTALL_NOT_WRITABLE`) instead of replacing it or stopping halfway. A symlinked settings file or `CLAUDE.md` is written through to its target; a link whose target doesn't exist is refused rather than replaced with a regular file. A file's BOM and CRLF line endings are kept. When a settings file has hand formatting that ghx can't reproduce (inline arrays, say), the rewrite reformats it and warns `INSTALL_REFORMATTED`; uninstall still restores the original bytes while the file is unchanged. Before writing, it copies each file it changes to `ghx-install/<scope>-<hash>/backups/<name>.bak-ghx-<time>` under `$CLAUDE_CONFIG_DIR` (or `~/.claude`), never into the repository, and reports each copy's path in `files[].backup`. Then it writes through a temp file and a rename. A second run with nothing to change reports `changed: []` and makes no backups.
- **Options.** `--no-hook` and `--no-snippet` leave a part out, and `--no-deny` leaves the deny rules out at project scope. `--deny` at user scope is refused (`VALIDATION`). `--hook-mode ask` sets `GHX_HOOK_MODE` (see Modes below), and `--hook-mode deny` removes it again. `--bin-dir ~/.local/bin` also links `ghx` there; it refuses to replace a file that isn't that link (`INSTALL_BIN_CONFLICT`), and the output says whether the directory is on your `PATH`.
- **Undo.** `ghx uninstall` (with the same `--scope`; the link a `--bin-dir` install made is in its record, so `--bin-dir` is needed only for another link; and `--no-snippet` to keep the CLAUDE.md block) removes only what ghx added: its hook entry, the deny rules it added, the `GHX_HOOK_MODE` it set, the settings containers it created, the marked block and the link. Install records what it added in `ghx-install/<scope>-<hash>/manifest.json` under `$CLAUDE_CONFIG_DIR` (or `~/.claude`), never in the settings file or the repository, so a deny rule or `GHX_HOOK_MODE` you had before stays. If a file is still exactly what ghx last wrote, uninstall puts back the original bytes from the backup, formatting and all; if you've edited it since, it removes ghx's entries and keeps your edits. An install from before that record is judged from its backups. Both scopes need `HOME` or `CLAUDE_CONFIG_DIR` for it. It also takes `--dry-run`.

## Settings

This is what `ghx install --scope project` merges in, for reference or to install by hand. To install by hand, paste it into a Claude Code settings file. Use `.claude/settings.json` to share it with a repo's contributors, or `.claude/settings.local.json` for yourself in one repo. For `~/.claude/settings.json`, leave out `permissions`: deny rules there apply to every repo, while the hook enforces only where `.github/ghx.json` exists. Merge it with what is already there. `ghx install` writes the hook command with absolute paths instead of a bare `ghx`.

```json
{
  "permissions": {
    "deny": [
      "Bash(gh pr create:*)",
      "Bash(gh pr edit:*)",
      "Bash(gh pr ready:*)",
      "Bash(gh pr merge:*)",
      "Bash(gh pr comment:*)",
      "Bash(gh pr review:*)",
      "Bash(gh pr close:*)",
      "Bash(gh run rerun:*)"
    ]
  },
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash|Monitor",
        "hooks": [{ "type": "command", "command": "ghx hook claude-pretooluse", "timeout": 5 }]
      }
    ]
  }
}
```

- **The deny rules** are the gh writes that ghx wraps, so each one has a validated replacement: `ghx pr merge` (or `ghx pr land`, which waits until mergeable first), `ghx pr create`, `ghx pr edit`, `ghx pr ready <pr>` (`--undo` for draft; any PR, no ghx block needed), `ghx pr review`, `ghx pr comment` (which also covers `close`, with `--close`) and `ghx ci rerun`. They are prefix rules, so they match the command as typed.
  - `gh pr reopen` is also wrapped (by `ghx ci retrigger`), but it is left out because reopening a PR is sometimes legitimate. Add `"Bash(gh pr reopen:*)"` if you want ghx to own it too.
- **Why a repo wants both.** `permissions.deny` rules match the command as typed, from the start. gh also takes `-R`/`--repo` before the command words, so `Bash(gh pr merge:*)` does not match `gh -R o/r pr merge 12` or `gh --repo=o/r pr create`. You also can't write a prefix rule for every repo. The hook parses the command, finds the gh command wherever the repo flag sits, and denies these writes. The deny rules still block the plain forms when the hook isn't running: when it isn't installed, when `ghx` isn't on the hook's `PATH`, or when the hook process itself crashes.
- **Either part works alone**, but neither covers everything alone. Where both match, both deny.
- **To ask about read suggestions instead of denying them**, set the mode in the same file: `"env": { "GHX_HOOK_MODE": "ask" }`. Use `"off"` to silence suggestions and the wait placement rewrite. Wrapped writes and `--allow-escape-sequences` are denied in every mode.
- By hand, `ghx` has to be on the `PATH` that Claude Code runs hooks with. Otherwise use the absolute path to the `ghx` binary (or to `bin/ghx.js` for npm), as `ghx install` does.

## The hook

`ghx hook claude-pretooluse` reads the PreToolUse event JSON on stdin and answers on stdout.

**It reads stdin implicitly.** Every other ghx command takes JSON only from `--input <file>` or an explicit `--input -`. The hook is the one exception: Claude Code's hook protocol delivers the event on stdin and closes it. The hook reads at most 1 MB and gives up after 2 seconds, so a terminal or a pipe that never closes can't hang it.

It registers with matcher `Bash|Monitor`.

**It enforces only in configured repos.** It reads `cwd` from the event and walks up to the nearest directory with a `.git` entry (a directory, or the file a worktree or submodule has). If that checkout has `.github/ghx.json`, every row below applies. If not, only the wait placement (`ghx ci wait`, `ghx pr land`) does, and gh reads and writes get no output. A missing `cwd`, or no checkout above it, counts as not configured. The walk is filesystem only (no gh, no git process) and takes well under a millisecond.

**A gh call aimed at another repo is judged by that repo.** When it names a repo explicitly (`-R`/`--repo`, a github.com URL as the selector right after the command words, which gh prefers to `-R`, or the repo of a `gh api repos/o/r/…` endpoint) and that repo isn't one of the checkout's own remotes (read from its git config file), the call is out of scope: `gh pr view 1 -R nodejs/node` from inside a ghx repo goes ahead. When the hook can't be sure which repo a call targets, it treats it as this one: a URL elsewhere in the command (`gh pr merge 1 --body https://github.com/nodejs/node/pull/2`) is a flag value, not a target, a `gh api` call that doesn't parse cleanly names no repo, and neither does a `gh api` path that isn't spelled plainly (an escape such as `%2F` or `%20`, whitespace, or a `.` or `..` segment, as in `repos/nodejs/node/../../o/r/pulls/1/merge`). A `-R`/`--repo` names a repo only when the word before it can't be a flag still waiting for its value: gh gives a string flag the next word even when it starts with `-`, so in `gh pr merge 1 -b -Rnodejs/node` the `-R…` is the body and the merge is in this repo. Since the hook doesn't know which flags take values, a `-R` straight after any flag without an attached `=value` counts as this repo too: write `gh pr merge 1 -R nodejs/node --squash`, not `gh pr merge 1 --squash -R nodejs/node`. The `--allow-escape-sequences` rule doesn't have this exemption: it applies to calls aimed at other repos too.

**It judges the words bash passes, after brace expansion.** Bash expands unquoted braces before gh runs, so `gh {pr,merge,1} --squash` is `gh pr merge 1 --squash`, and `gh api -X PUT repos/o/r/pulls/1/{merge,}` calls the merge endpoint. The hook follows bash 5.2's rules: comma lists, sequences (`{1..3}`, `{01..10..2}`, `{a..e}`), nesting, text before and after the braces, and several braces in one word, in the command word too. Braces in quotes or after a backslash, `${…}`, `{}` and `{a}` stay as typed, and so do the assignments in front of a command (`X={a,b} cmd`). A denial quotes the command as typed and as expanded. One word may expand to at most 1024 words, and one command to 16,384, within a step budget. When an expansion runs past those limits, or is one the hook does not model (a letter range through `\` or a backquote, a number past 32 bits, a line continuation inside the word), the hook can't tell what runs. If that expansion is in a gh call, an `eval`, a shell, or the words that pick the command, it denies the call in every mode, as a wrapped write. Elsewhere, as in `echo {1..5000}`, it changes nothing. Zsh, which expands braces differently, is not modeled.

**It reads heredocs and substitutions as bash does.**

- **Heredocs.** The delimiter is any word after `<<` or `<<-`, with its quotes removed (`'E F'`, `"$E"`, `\$E`, `$'E\x4fF'`, `1`). The body ends only at a line that is exactly the delimiter (after leading tabs, for `<<-`). The body is data unless a shell reads it (`bash <<'EOF'`), but when no part of the delimiter word is quoted, the body's `$(…)` and backquotes run, so the hook checks them. If the hook can't read a delimiter word as bash does (none at all, a substitution or `${…}` in it, an odd `$'…'` escape), or a body has no delimiter line, it can't tell what runs after it. It then denies the call in every mode.
- **Substitutions.** An unquoted `$(…)` or backquote stays part of the word that holds it, and the hook checks the commands inside it too.
- **Computed command names.** When the shell computes a command's name (`$GH`, `"$GH"`, `g$(:)h`, ``g`:`h``, `$'gh'`, a glob such as `/usr/bin/g?`), the hook judges the call as if it were gh. If it would then be a raw gh write that ghx wraps, the hook denies it in every mode. So `"$EDITOR" file` and `$PYTHON script.py` still run, and so does a path that ends in `/ghx`.
- **Computed gh commands.** When the shell computes a gh call's command group, or its verb under `pr` or `run` (`gh pr "$V" 1`, `gh pr $(echo merge) 1`), the hook can't tell which command runs. It denies the call in every mode. `gh api` endpoints and other arguments (`gh pr view "$PR"`) are not affected.
- **Deep nesting.** The hook reads `"$(` inside `"$(` up to 64 levels, and a script inside a script (`bash -c`, a `$(…)` in double quotes, `eval`) up to 3 levels down. Past either limit, the hook denies the call in every mode if the unread part could name gh. That means it mentions `gh` (with quotes and backslashes removed), or it holds something that can build a command word: `$`, a backquote, a backslash, a glob character (`*?[`) or `{`. That catches `g$'h'`, `g${u}h` and `` g`:`h `` as well as `gh`. Otherwise the limit changes nothing. Past 64 levels of `"$(` the text always holds `$`, so that case is always denied.
- **Functions.** The body of `function g { … }` is read like the body of `g() { … }`, so `function g { gh "$@"; }` is judged as a gh call whose group the shell computes.

**It follows gh run by another command.**

- **Wrappers.** The hook strips the command wrappers it knows, with their flags: `command`, `exec`, `nohup`, `builtin`, `sudo -u bob`, `nice -n 5`, `stdbuf -oL`, `env` (and `env -S '…'`, whose string it reads as the command), `timeout`, `watch`, `xargs`, `parallel` (its command up to `:::`, or each argument after `:::` when there is no command), and `perl -e 'alarm …'`. It also reads the command of each `find … -exec`/`-execdir`/`-ok`/`-okdir … ;` (or `{} +`), up to 8 levels deep.
- **gh among other words.** For any other command, a `gh` word (or a path ending in `/gh`) anywhere in its arguments counts as a gh call running the words after it, up to `;`, `+`, `&&`, `|` or `:::`. So does a `gh` inside an argument that holds a command line (`ssh host 'gh pr merge 1'`, `su -c 'cd x && gh pr merge 1'`), split on blanks and shell operators. If that gh call is a raw gh write that ghx wraps, the hook denies it in every mode. This over-denies on purpose: `echo gh pr merge 1` (unquoted) is denied too. Some programs' arguments are text, not command lines, and are not split:
  - `gh`, `ghx` and `git`;
  - text tools: `grep`, `rg`, `ag`, `ack`, `sed`, `awk`, `jq`;
  - `echo` and `printf`;
  - package managers, runtimes and test runners: `npm`, `pnpm`, `yarn`, `npx`, `bun`, `deno`, `node`, `tsx`, `vitest`, `jest`, `mocha`, `pytest`, `cargo`, `go` and the like.

  So `git commit -m "… gh pr merge …"`, `grep 'gh pr merge' file`, `echo "gh pr merge is blocked" >> NOTES.md` and `npm test -- -t "denies gh pr merge"` still run. The trade-off: a gh call quoted inside one of these programs' arguments is not checked. Of these, only package runners run a command line, and their `-c`/`--call` value (`npx -c 'gh …'`, `npm exec --call='gh …'`) is still split. What `echo` or `printf` print runs only if it is piped into a shell, which the hook does not follow (see below). The hook checks at most 256 such gh calls of at most 128 words each in one command; past that it denies.
- **Words from input.** `xargs` and `parallel` add their input to the command, and `xargs -I{}`, `parallel {}` and `find -exec {}` put it where the placeholder stands. A gh call whose group, verb under `pr` or `run`, or `gh api` endpoint comes from input (`echo merge 1 | xargs gh pr`, `xargs gh`, `xargs -I{} gh pr {} 1`) can't be read, so the hook denies it in every mode, unless it asks for `--help`/`-h`. So does `xargs gh api <endpoint>` when the endpoint is one a ghx command replaces, since the input can add `-X PUT`. Arguments from input are fine: `xargs -I{} gh pr diff {}` runs as before.

In a configured repo it handles these cases:

| Tool call | Reply |
|---|---|
| Bash or Monitor: a raw gh write that ghx wraps, with or without `-R`/`--repo` anywhere in it. These are `gh pr merge`, `gh pr create`, `gh pr edit`, `gh pr ready`, `gh pr review`, `gh pr comment`, `gh pr close` and `gh run rerun` (the deny list above), plus a `gh api` write to an endpoint a ghx command replaces, such as `gh api -X PUT repos/o/r/pulls/12/merge`. A `gh api` call is read the way passthrough reads it, so every spelling counts: `--method PUT`, `--method=put`, `-XPUT`, `-X=PUT`, `-iXPUT` (the last method flag wins), any write method, the implicit POST of `-f`/`-F`/`--field`/`--raw-field`/`--input`, and an endpoint with a leading `/`, a full `https://api.github.com/…` URL, `{owner}/{repo}`, `repositories/<id>/…`, a `?query`, a trailing `/`, a percent-escape (`%6Derge`, `pulls%2F1%2Fmerge`), whitespace around a segment (`pulls/1%20/merge`, `pulls/%091/merge`) or a `.` or `..` segment. A path whose `..` climbs above its root, or that mixes `..` with an escaped `/`, can't be placed and counts as a match | `deny` in **every** mode, including `off`, with a reason quoting the exact replacement, such as `ghx pr merge 12 -R o/r`; for `gh pr create` and `gh pr edit` it names `ghx pr create --example` (`ghx pr edit --example`), which prints a valid input for the repo. This check runs first, so chaining a write after `ghx ci wait` doesn't get it rewritten instead |
| Bash, main thread: a command that starts with `ghx ci wait` or `ghx pr land` (after optional whitespace or `VAR=value` prefixes), without `run_in_background: true` | `updatedInput`: the whole tool input with `run_in_background: true`. **No `permissionDecision`**, so your permission rules still apply to the rewritten call |
| Bash, subagent (the event carries `agent_id`), or an explicit `--foreground` anywhere: the same commands, without `run_in_background: true` | `updatedInput`: `--foreground` inserted after the verb (so a `Bash(ghx ci wait:*)` rule still matches) and `timeout` raised to the Bash tool's 10-minute cap. The wait returns within 9 minutes, exit 15 if CI hasn't settled, and the subagent re-runs the identical command. A subagent can't end its turn and be woken by a background task, so a background wait made it hand back mid-wait. No `permissionDecision`. An explicit `run_in_background: true`, `--help`, `-h` or `--schema` is left alone |
| Bash or Monitor: gh polling CI in a loop. That means `gh pr checks`, `gh run watch`, `gh run list`, `gh run view`, a check-runs or statuses `gh api` GET, `ghx pr status`, `ghx ci wait` or `ghx pr land`, inside `while`/`until`, `watch`, or next to a `sleep` (a `for` over a fixed list, such as one status per PR, is not polling on its own) | `deny`, with a reason naming `ghx ci wait <pr>`: with `run_in_background: true` in the main thread, in the foreground with `--foreground` in a subagent. The PR number, or `run:<id>` for a `gh run` command, is taken from the command when it is there |
| Monitor running `ghx ci wait` or `ghx pr land` | `deny`, with the same main-thread or subagent advice |
| Bash or Monitor: a gh read that ghx wraps (`gh pr view`, `gh pr checks`, `gh run view --log`, `gh run watch`, …), or `gh pr reopen` | `deny`, with a reason quoting the exact replacement, such as `ghx pr status 3266` or `ghx ci why run:123`. (Typed as `ghx pr view 3266`, the same read runs `ghx pr status` with a `REDIRECTED` warning instead; the hook only sees raw gh) |
| Bash or Monitor: any gh call with `--allow-escape-sequences` (bare or `=value`, before any `--`), whichever repo it names, such as `gh pr diff 12 --allow-escape-sequences`, `gh api …/actions/jobs/<id>/logs --allow-escape-sequences`, `gh gist view …` or `gh release download … -O -`. gh 2.97.0+ takes the flag on `api`, `pr diff`, `gist view` and `release download` to print output that holds raw terminal escape sequences, which can rewrite what a terminal or the transcript shows | `deny` in **every** mode, including `off`, logged as rule `escape-sequences`. The reason names what to run instead: `ghx pr diff <n> --name-only` or `git fetch origin pull/<n>/head` and a local `git diff` for a diff, `ghx ci why job:<id>` for a job log (it writes the log, cleaned, to `failing.logPath`), `--output <file>` or `-D <dir>` for a release asset. It runs after the wrapped-write check, so a wrapped write that also carries the flag is still reported as a wrapped write |
| Anything else, including allowlisted gh reads such as `gh pr diff` or a single `gh run list` | No output: the call goes ahead as usual |

The replacements come from two sources, so they stay in step with the commands:

- the passthrough refusal table in `src/passthrough/policy.ts`, which builds the exact replacement argv;
- every command spec's `replaces` list, generated into `src/hook/replaces.generated.json` by `pnpm docs:gen`.

**Modes.** `GHX_HOOK_MODE` picks how a read suggestion is delivered. It never changes the reply to a wrapped write or to a gh call with `--allow-escape-sequences`, which is always `deny`:

| `GHX_HOOK_MODE` | Effect on suggestions |
|---|---|
| `deny` (default; also any unrecognised value) | `permissionDecision: "deny"`. The agent gets the reason and runs the ghx replacement, with no one in the loop |
| `ask` | `permissionDecision: "ask"`. You get a permission dialog showing the reason; the agent waits on it and sees the reason only if you refuse. In auto mode and in background subagents, that stalls the run until someone answers |
| `off` | No suggestions and no wait placement rewrite. Wrapped writes and `--allow-escape-sequences` are still denied |

The wait placement rewrite never carries a decision in any mode.

**It fails open, except for gh.** Unparseable stdin, an unknown tool, a missing `tool_input`, or a `cwd` it can't resolve to a configured repo exits 0 with no output (for gh calls), so a broken ghx never blocks the agent. An internal error (a bug in the hook) is different. If the Bash or Monitor command could name gh, the hook denies it in every mode. That means it mentions `gh` anywhere (with quotes and backslashes removed, so `ghx`, `/usr/bin/gh` and `GH_TOKEN` count), or it holds `$`, a backquote, a backslash, a glob character or `{`, any of which can spell gh (`g$'h'`, `$GH`). The command might be a raw gh write that ghx wraps, so the deny's reason says the hook hit an internal error and couldn't check it. Any other command still gets no output, so a hook bug can't block every command, though on an internal error this wider test also denies ordinary commands that use `$` or a glob. It makes no gh or network calls, and loads only its own module, which keeps it well under the 100 ms budget.

**It is a guardrail, not a security boundary.** The hook catches the ways an agent is likely to run a raw gh write by mistake. It can't stop a determined attempt to get around it. To enforce merge rules, use GitHub branch protection or rulesets on the repo. Known gaps, all present before the shell-scanner fixes:

- **Commands a shell reads from a pipe or a here-string.** `echo 'gh pr merge 1' | bash`, `bash <<<'gh pr merge 1'`, `sh -s <<<…`, `source /dev/stdin <<<…`, and a bare `parallel` reading commands from stdin. (A heredoc to a shell, `bash <<'EOF'`, is read.)
- **Interpreters and tools that run commands.** `system()` and the like in perl, python, node, ruby and awk; sed's `e` command and the `e` flag of `s///`; `grep --pre` and `rg --pre`; git aliases (`git -c alias.x='!gh …' x`), `core.pager`, `core.editor`, `git rebase --exec` and `git submodule foreach`; `vim -c '!…'`; `make -f -`; `at` and `batch`.
- **Other names for gh.** Shell aliases, `hash -p`, and a copy or symlink of gh under another name.
- **Computed pieces it doesn't model.** A computed command name together with a computed group (`$GH $G merge 1`), a computed `gh api` endpoint (`gh api -X PUT "$EP"`), and zsh's own expansion rules.

**Version note.** `updatedInput` without a permission decision was verified on Claude Code 2.1.280. Re-check it after a Claude Code upgrade with `node scripts/spike-hook.ts`, which works in a temp directory and never touches your settings.

## Logs for evaluation (opt-in)

Two local NDJSON logs record what the hook and ghx do, for measuring ghx against raw gh ([plan 07](../plans/07-ghx-eval.md)). Both are **off by default**: nothing is written unless the variable is set. They append to the path you give, write nothing else anywhere, never print to stdout or stderr, and a failed write (a missing directory, say) changes no reply, output or exit code. Neither sends anything over the network.

| Variable | Written by | One line per |
|---|---|---|
| `GHX_HOOK_LOG=<path>` | `ghx hook claude-pretooluse` | Bash or Monitor command the hook sees, raw gh included: `session_id`, `tool_use_id`, `cwd`, `command`, the reply as `decision` (`allow`, `rewrite`, `ask`, `deny`) and the `rule` that fired |
| `GHX_LOG=<path>` | every other ghx invocation | ghx call, written when it exits: `argv`, exit code, duration, stdout and stderr bytes, `session_id` (from `CLAUDE_CODE_SESSION_ID`) and `cwd`, and each gh and git call behind it with its argv, exit code and duration |

Set them in the settings `env` block, which reaches both the Bash tool and hooks: `"env": { "GHX_HOOK_LOG": "/abs/path/hook.ndjson", "GHX_LOG": "/abs/path/ghx.ndjson" }`. Use absolute paths; a relative one resolves against each process's working directory. `joinInvocations` in `src/hook/join.ts` joins the two logs, giving each ghx invocation the `tool_use_id` of the Bash call that ran it.
