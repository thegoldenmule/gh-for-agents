// ghx doctor (01 §8): gh on PATH and its version, feature probes, auth on the target host, git and
// the cwd repo, and the config. Every probe is caught: doctor reports, it does not crash.
import { accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { fetchWorkflowFile, latestMergeGroupRun, listWorkflows } from '../ci/github.ts';
import { defaultBranchOf } from '../ci/subject.ts';
import { fetchRequiredSources } from '../ci/wait/fetch.ts';
import { hasMergeGroupTrigger } from '../ci/workflow-triggers.ts';
import type { ConfigSource } from '../config/load.ts';
import { defineCommand } from '../core/command.ts';
import { rethrowControlFlow } from '../core/control-flow.ts';
import { GhxError, isGhxError } from '../core/errors.ts';
import { ExitCode } from '../core/exit.ts';
import { type Gh, GhFailure } from '../gh/index.ts';
import { type ResolvedRepo, resolveCwdRepo } from '../gh/repo.ts';
import { DEFAULT_HOST, type RepoRef, repoSlug } from '../gh/types.ts';
import { MIN_GH_VERSION, versionAtLeast } from '../gh/version.ts';
import { hookWarnings, InstallReport, inspectInstall } from '../install/inspect.ts';
import { mapLimit } from '../pr/status/batch.ts';

const Check = z.object({ name: z.string(), ok: z.boolean(), message: z.string(), hint: z.string().nullable() });

const Output = z.object({
  ok: z.boolean(),
  gh: z.object({
    path: z.string().nullable(),
    version: z.string().nullable(),
    minVersion: z.string(),
    ok: z.boolean(),
  }),
  auth: z.object({ host: z.string(), login: z.string().nullable(), ok: z.boolean(), scopes: z.array(z.string()) }),
  git: z.object({
    ok: z.boolean(),
    toplevel: z.string().nullable(),
    repo: z.string().nullable(),
    repoSource: z.string().nullable(),
  }),
  config: z.object({
    status: z.enum(['valid', 'missing', 'invalid', 'skipped']),
    source: z.record(z.string(), z.unknown()).nullable(),
    issues: z.array(z.unknown()).optional(),
  }),
  checks: z.array(Check),
  install: InstallReport,
});
type Output = z.output<typeof Output>;

const AuthStatus = z.object({
  hosts: z.record(
    z.string(),
    z.array(
      z
        .object({
          state: z.string(),
          active: z.boolean(),
          host: z.string(),
          login: z.string().optional(),
          scopes: z.string().optional(),
          error: z.string().optional(),
        })
        .loose(),
    ),
  ),
});

function findOnPath(cmd: string, path: string | undefined): string | null {
  if (isAbsolute(cmd)) return cmd;
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, cmd);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // not here
    }
  }
  return null;
}

function sourceJson(s: ConfigSource): Record<string, unknown> {
  if (s.kind === 'local') return { kind: 'local', path: s.path };
  if (s.kind === 'remote') return { kind: 'remote', repo: repoSlug(s.repo), ref: s.ref, path: s.path };
  return { kind: 'default' };
}

// ── Merge-queue preflight (--merge-queue) ─────────────────────────────────
/** The names of the two preflight checks; a failed one maps to exit 9 (STATE). */
const QUEUE_CHECKS = ['QUEUE_NO_REQUIRED_CHECKS', 'QUEUE_TRIGGER_MISSING'] as const;

const ROLLOUT =
  'Rollout order: make the required checks exist and run on merge_group first, then turn on the merge queue.';

type CheckEntry = z.input<typeof Check>;

/** Workflow files read at once by the trigger check. */
const WORKFLOW_READS = 5;

/** One workflow file's outcome in the trigger check; `skipped` once another file had the trigger. */
type Read = { kind: 'triggered' | 'read' | 'missing' | 'skipped' } | { kind: 'unreadable'; reason: string };

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** QUEUE_NO_REQUIRED_CHECKS: the effective rules plus branch protection require at least one status check. */
async function requiredChecksEntry(gh: Gh, repo: RepoRef, branch: string): Promise<CheckEntry> {
  const name = QUEUE_CHECKS[0];
  const hint =
    `Require the status checks the queue must wait for on ${branch} (a ruleset's "Require status checks to pass", or branch protection), ` +
    `and make sure each also runs on merge_group. With none required, the queue merges without waiting for CI. ${ROLLOUT}`;
  let req: Awaited<ReturnType<typeof fetchRequiredSources>>;
  try {
    req = await fetchRequiredSources({ gh, repo, base: branch, requireComplete: true });
  } catch (e) {
    rethrowControlFlow(e);
    return {
      name,
      ok: false,
      message: `Could not evaluate the required status checks on ${branch}: reading its rules and branch protection failed: ${errText(e)}`,
      hint: `Re-run with a token that can read the rules (GET rules/branches/${branch}) and the branch (GET branches/${branch}) of ${repoSlug(repo)}. ${ROLLOUT}`,
    };
  }
  const { rules, branch: protection } = req.sources;
  const all = [...new Set([...(rules ?? []), ...(protection ?? [])])];
  const evidence = [
    rules === null
      ? `the rules for ${branch} could not be read (404)`
      : `the rules for ${branch} require ${rules.length ? rules.join(', ') : 'none'}`,
    protection === null
      ? `the branch could not be read (404)`
      : protection.length === 0 && req.branchChecksHidden
        ? 'the branch is protected, but its required status checks are not in the reply (GitHub may hide them from a token without push access)'
        : `branch protection requires ${protection.length ? protection.join(', ') : 'none'}`,
  ].join('; ');
  if (all.length > 0) {
    return {
      name,
      ok: true,
      message: `${branch} requires ${plural(all.length, 'status check')}: ${evidence}.`,
      hint: null,
    };
  }
  const unknown = rules === null || protection === null || req.branchChecksHidden === true;
  return {
    name,
    ok: false,
    message: `${unknown ? 'Could not confirm any' : 'No'} required status check on ${branch}: ${evidence}.`,
    hint,
  };
}

/** QUEUE_TRIGGER_MISSING: some active Actions workflow on the default branch has a `merge_group` trigger. */
async function triggerEntry(gh: Gh, repo: RepoRef, branch: string): Promise<CheckEntry> {
  const name = QUEUE_CHECKS[1];
  const hint =
    `Add merge_group to the on: of each workflow that produces a required check (for example on: {pull_request: {}, merge_group: {}}) ` +
    `and merge it to ${branch}; without it the required checks never report on a merge group. ${ROLLOUT}`;
  // The latest merge-group run is evidence either way; failing to read it never fails the check.
  let latest: string;
  try {
    const run = await latestMergeGroupRun({ gh, repo });
    latest = run
      ? `latest merge_group run: ${run.html_url ?? `run ${run.id}`} (${run.conclusion ?? run.status ?? 'unknown'}, ${run.created_at})`
      : 'no merge_group run yet';
  } catch (e) {
    rethrowControlFlow(e);
    latest = `the latest merge_group run could not be read: ${errText(e)}`;
  }
  let listed: Awaited<ReturnType<typeof listWorkflows>>;
  try {
    listed = await listWorkflows({ gh, repo });
  } catch (e) {
    rethrowControlFlow(e);
    return {
      name,
      ok: false,
      message: `Could not evaluate the merge_group trigger: listing the Actions workflows failed: ${errText(e)}; ${latest}.`,
      hint: `Re-run with a token that can read Actions (actions:read) and contents (contents:read). ${ROLLOUT}`,
    };
  }
  const files = listed.workflows.filter((w) => w.path.startsWith('.github/workflows/'));
  const active = files.filter((w) => w.state === 'active');
  // Read a few files at a time, and start no new read once one has the trigger: a pass needs only one,
  // while a miss needs them all. Reads start in list order, so the first file with the trigger is always
  // read, and naming only it keeps the message the same however the reads interleave.
  let found = false;
  const results = await mapLimit(active, WORKFLOW_READS, async (w): Promise<Read> => {
    if (found) return { kind: 'skipped' };
    try {
      const file = await fetchWorkflowFile({ gh, repo, path: w.path, ref: branch });
      if (file.status !== 'ok')
        return file.status === 'missing' ? { kind: 'missing' } : { kind: 'unreadable', reason: file.reason };
      const has = hasMergeGroupTrigger(file.text);
      if (has) found = true;
      return { kind: has ? 'triggered' : 'read' };
    } catch (e) {
      rethrowControlFlow(e);
      return { kind: 'unreadable', reason: errText(e) };
    }
  });
  const pathsOf = (kind: Read['kind']) => active.filter((_, i) => results[i]?.kind === kind).map((w) => w.path);
  const first = pathsOf('triggered')[0];
  if (first !== undefined) {
    return { name, ok: true, message: `merge_group triggers ${first} on ${branch}; ${latest}.`, hint: null };
  }
  const read = pathsOf('read');
  const gone = pathsOf('missing');
  const unreadable = active.flatMap((w, i) => {
    const r = results[i];
    return r?.kind === 'unreadable' ? [`${w.path} (${r.reason})`] : [];
  });
  const skipped = files.length - active.length;
  const evidence = [
    `${plural(read.length, 'active workflow file')} read on ${branch}${read.length ? ` (${read.join(', ')})` : ''}, none with a merge_group trigger`,
    ...(gone.length ? [`not on ${branch}: ${gone.join(', ')}`] : []),
    ...(skipped ? [`${plural(skipped, 'disabled workflow')} not read`] : []),
    ...(listed.truncated ? ['the workflow list was truncated at 300'] : []),
    latest,
  ].join('; ');
  if (unreadable.length > 0) {
    return {
      name,
      ok: false,
      message: `Could not evaluate the merge_group trigger: ${plural(unreadable.length, 'workflow file')} could not be read: ${unreadable.join(', ')}; ${evidence}.`,
      hint: `Reading workflow files needs contents:read; re-run with a token that has it. ${ROLLOUT}`,
    };
  }
  return {
    name,
    ok: false,
    message:
      files.length === 0
        ? `No Actions workflow in ${repoSlug(repo)}, so nothing runs on merge_group; ${latest}.`
        : `No active Actions workflow on ${branch} has a merge_group trigger: ${evidence}.`,
    hint,
  };
}

/** Both preflight checks for the repo's default branch. Every read is caught: doctor reports, it does not crash. */
async function mergeQueueChecks(gh: Gh, repo: RepoRef): Promise<CheckEntry[]> {
  let branch: string;
  try {
    branch = await defaultBranchOf(gh, repo);
  } catch (e) {
    rethrowControlFlow(e);
    const slug = repoSlug(repo);
    const message = `Not evaluated: the default branch of ${slug} could not be read: ${errText(e)}`;
    const queue = QUEUE_CHECKS.map((name) => ({ name, ok: false, message, hint: `Check access to ${slug}.` }));
    // A 404 is a repository that does not exist or this token cannot see (a mistyped --repo): the repo
    // check fails too, so the exit is 2 like doctor's other repo errors, not 9.
    if (e instanceof GhFailure && e.failure.code === 'GH_NOT_FOUND') {
      return [
        {
          name: 'repo',
          ok: false,
          message: `${slug} was not found, or this token cannot see it.`,
          hint: 'Check --repo owner/name (or the git remote), and that gh is logged in to an account with access.',
        },
        ...queue,
      ];
    }
    return queue;
  }
  return [await requiredChecksEntry(gh, repo, branch), await triggerEntry(gh, repo, branch)];
}

export default defineCommand({
  name: ['doctor'],
  summary: 'Check the setup: gh version and features, auth, git, the target repo and its config.',
  description:
    "--merge-queue adds a read-only preflight of the repository's default branch for a merge queue, runnable before the queue is turned on: " +
    'QUEUE_NO_REQUIRED_CHECKS fails when its effective rules and branch protection require no status check, and QUEUE_TRIGGER_MISSING when no active ' +
    'Actions workflow on it has a merge_group trigger (the latest merge_group run is linked when there is one). ' +
    'Rollout order: make the required checks exist and run on merge_group first, then turn on the queue. ' +
    'A failed preflight exits 9, unless an env (4), config (3) or repo (2) exit applies first.',
  kind: 'read',
  needs: { repo: 'optional', config: 'optional' },
  input: z.strictObject({
    mergeQueue: z
      .boolean()
      .default(false)
      .describe(
        'Also preflight the default branch for a merge queue: required status checks and a merge_group workflow trigger. Put both in place before turning the queue on',
      ),
  }),
  output: Output,
  brief: ['ok', 'checks', 'config.status'],
  examples: [
    { argv: 'ghx doctor' },
    { argv: 'ghx doctor --repo owner/name' },
    {
      argv: 'ghx doctor --merge-queue',
      note: 'Before turning on a merge queue: required checks and a merge_group trigger',
    },
  ],
  exitCode: (o) => {
    if (!o.gh.ok || !o.auth.ok || !o.git.ok) return ExitCode.ENV;
    if (o.config.status === 'invalid' || o.config.status === 'missing') return ExitCode.CONFIG;
    // An unresolvable repo (e.g. two remotes and no gh default) is fixed by passing --repo.
    if (o.checks.some((c) => c.name === 'repo' && !c.ok)) return ExitCode.USAGE;
    // The repository is not ready for a merge queue: a state to change on GitHub, not a ghx bug.
    if (o.checks.some((c) => (QUEUE_CHECKS as readonly string[]).includes(c.name) && !c.ok)) return ExitCode.STATE;
    return o.ok ? ExitCode.OK : ExitCode.INTERNAL;
  },
  async run(input, ctx) {
    const checks: z.input<typeof Check>[] = [];
    const add = (name: string, ok: boolean, message: string, hint: string | null = null) =>
      checks.push({ name, ok, message, hint });

    for (const k of Object.keys(ctx.env)
      .filter((key) => key.startsWith('GHX_TEST_'))
      .sort()) {
      ctx.warn({
        code: 'TEST_HOOKS_SET',
        message: `${k} is set; test seams are active. Unset it outside the test suite.`,
      });
    }

    // gh: on PATH, version, feature probes.
    const ghCmd = ctx.env.GHX_GH_PATH || 'gh';
    const gh: Output['gh'] = {
      path: findOnPath(ghCmd, ctx.env.PATH),
      version: null,
      minVersion: MIN_GH_VERSION,
      ok: false,
    };
    let ghPresent = false;
    try {
      const v = await ctx.gh.version();
      ghPresent = true;
      gh.version = v.raw;
      const fresh = versionAtLeast(v, MIN_GH_VERSION);
      add(
        'gh-version',
        fresh,
        `gh ${v.raw}${fresh ? '' : ` is older than ${MIN_GH_VERSION}`}`,
        fresh ? null : 'Upgrade GitHub CLI (brew upgrade gh).',
      );
    } catch (e) {
      const missing = isGhxError(e, 'ENV_GH_MISSING');
      gh.path = null;
      add(
        'gh-version',
        false,
        missing ? `${ghCmd} not found on PATH.` : `gh --version failed: ${(e as Error).message}`,
        'Install GitHub CLI: https://cli.github.com',
      );
    }

    // Auth on the target host (feature probe 1: auth status --json).
    const resolved: ResolvedRepo | undefined = await ctx.tryRepo().catch((e: unknown) => {
      add('repo', false, (e as Error).message, isGhxError(e) ? (e.hint ?? null) : null);
      return undefined;
    });
    if (!resolved) {
      // needs.repo is optional, so tryRepo() returns nothing on an ambiguous cwd; doctor must say so.
      const cwd = await resolveCwdRepo(ctx.git, ctx.env);
      if (cwd.ambiguous) {
        const list = cwd.ambiguous.map((a) => `${a.remote} → ${repoSlug(a.repo)}`).join(', ');
        add(
          'repo',
          false,
          `several GitHub remotes and none is the gh default: ${list}`,
          'Pass --repo owner/name, or run: gh repo set-default',
        );
      }
    }
    const host = resolved?.repo.host ?? ctx.env.GH_HOST ?? DEFAULT_HOST;
    const auth: Output['auth'] = { host, login: null, ok: false, scopes: [] };
    let jsonProbe = false;
    if (ghPresent) {
      try {
        const status = await ctx.gh.json(
          { args: ['auth', 'status', '--json', 'hosts'], retry: 'none', timeoutMs: 15_000 },
          AuthStatus,
        );
        jsonProbe = true;
        const accounts = status.hosts[host] ?? [];
        const active = accounts.find((a) => a.active) ?? accounts[0];
        if (!active) {
          add(
            'auth',
            false,
            `gh is not authenticated for ${host}.`,
            `Run 'gh auth login${host === DEFAULT_HOST ? '' : ` --hostname ${host}`}' (a human must do this).`,
          );
        } else {
          auth.login = active.login ?? null;
          auth.scopes = (active.scopes ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const good = active.state === 'success';
          // Fine-grained and app tokens report no scopes; only a classic token's missing `repo` scope is a finding.
          const repoScope = auth.scopes.length === 0 || auth.scopes.includes('repo');
          auth.ok = good && repoScope;
          add(
            'auth',
            auth.ok,
            good
              ? `${auth.login ?? 'unknown'} on ${host}${repoScope ? '' : ' (token lacks the repo scope)'}`
              : `gh auth for ${host} is in state '${active.state}'${active.error ? `: ${active.error}` : ''}`,
            auth.ok ? null : good ? `Run 'gh auth refresh -s repo'.` : `Run 'gh auth login' (a human must do this).`,
          );
        }
      } catch (e) {
        add(
          'auth',
          false,
          `gh auth status --json failed: ${(e as Error).message}`,
          `gh ${MIN_GH_VERSION}+ is required for this probe; upgrade gh.`,
        );
      }
      add(
        'feature: auth status --json',
        jsonProbe,
        jsonProbe ? 'available' : 'unavailable',
        jsonProbe ? null : `Upgrade gh to ${MIN_GH_VERSION}+.`,
      );

      // Feature probe 2: pr checks --json.
      try {
        const help = await ctx.gh.exec({ args: ['pr', 'checks', '--help'], retry: 'none', timeoutMs: 15_000 });
        const has = /--json\b/.test(help.stdout);
        add('feature: pr checks --json', has, has ? 'available' : 'unavailable', has ? null : 'Upgrade gh to 2.50.0+.');
      } catch (e) {
        add('feature: pr checks --json', false, `gh pr checks --help failed: ${(e as Error).message}`, 'Upgrade gh.');
      }
    }
    gh.ok =
      ghPresent && checks.filter((c) => c.name === 'gh-version' || c.name.startsWith('feature:')).every((c) => c.ok);

    // git and the cwd repo (informational).
    const git: Output['git'] = { ok: false, toplevel: null, repo: null, repoSource: null };
    git.ok = await ctx.git.available();
    git.toplevel = (await ctx.git.toplevel()) ?? null;
    if (resolved) {
      git.repo = repoSlug(resolved.repo);
      git.repoSource = resolved.source;
    }
    add(
      'git',
      git.ok,
      git.ok
        ? git.toplevel
          ? `checkout at ${git.toplevel}`
          : 'git present; cwd is not a checkout'
        : 'git not found on PATH.',
      git.ok ? null : 'Install git.',
    );

    // Config of the target repo.
    let config: Output['config'] = { status: 'skipped', source: null };
    if (resolved || git.toplevel) {
      try {
        const loaded = await ctx.config();
        config =
          loaded.source.kind === 'default'
            ? { status: 'missing', source: null }
            : { status: 'valid', source: sourceJson(loaded.source) };
        add(
          'config',
          config.status === 'valid',
          config.status === 'valid' ? `valid (${loaded.source.kind})` : 'no .github/ghx.json',
          config.status === 'valid' ? null : "Run 'ghx init'.",
        );
      } catch (e) {
        if (e instanceof GhxError && e.code.startsWith('CONFIG_')) {
          const issues = Array.isArray(e.details?.issues) ? (e.details?.issues as unknown[]) : [];
          config = {
            status: 'invalid',
            source: (e.details?.source as Record<string, unknown> | undefined) ?? null,
            issues,
          };
          add('config', false, e.message, e.hint ?? null);
        } else if (e instanceof GhFailure) {
          add('config', false, `could not fetch the config: ${e.message}`, e.hint ?? null);
        } else {
          throw e;
        }
      }
    }

    // Merge-queue preflight of the default branch (read-only), after the normal checks.
    if (input.mergeQueue) {
      if (!resolved) {
        if (!checks.some((c) => c.name === 'repo' && !c.ok)) {
          add(
            'repo',
            false,
            '--merge-queue needs a repository, and none was resolved from the cwd.',
            'Pass --repo owner/name, or run it in a checkout of the repository.',
          );
        }
      } else if (!ghPresent) {
        for (const name of QUEUE_CHECKS) add(name, false, 'Not evaluated: gh is not available.', 'Fix gh first.');
      } else {
        const queue = await mergeQueueChecks(ctx.gh, resolved.repo);
        // The repository does not exist (or is invisible to this token): its config cannot be read either,
        // so a config "missing" from it is no finding, and exit 2 (repo) must not lose to exit 3 (config).
        if (queue.some((c) => c.name === 'repo' && !c.ok)) {
          config = { status: 'skipped', source: null };
          const at = checks.findIndex((c) => c.name === 'config');
          if (at >= 0) checks.splice(at, 1);
        }
        checks.push(...queue);
      }
    }

    // ghx install state (informational: never part of ok or the exit code).
    // A standalone-binary hook names another ghx executable: ask it its version (bounded, never fatal).
    const versionOf = async (exe: string): Promise<string | null> => {
      try {
        const r = await ctx.proc({
          cmd: exe,
          args: ['version'],
          env: ctx.env,
          cwd: ctx.cwd,
          signal: ctx.signal,
          timeoutMs: 5_000,
        });
        const v = r.exitCode === 0 ? (JSON.parse(r.stdout) as { version?: unknown }).version : undefined;
        return typeof v === 'string' ? v : null;
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        return null;
      }
    };
    const install = await inspectInstall(ctx.env, ctx.git, { versionOf });
    for (const [scope, s] of Object.entries(install)) {
      const flag = scope === 'project' ? ' --scope project' : '';
      if (s?.hook.installed && s.hook.missingPaths.length > 0) {
        ctx.warn({
          code: 'INSTALL_HOOK_STALE',
          message: `The ${scope} ghx hook runs ${s.hook.missingPaths.join(', ')}, which no longer exists; it fails open. Re-run ghx install${scope === 'project' ? ' --scope project' : ''}.`,
        });
      }
      // A hook that still runs, but runs another ghx, node or kind of install than this one.
      if (s) for (const w of hookWarnings(scope as 'user' | 'project', s.hook)) ctx.warn(w);
      // User scope expects no deny rules; only ones an earlier ghx install left behind are worth a warning.
      if (s?.deny.expected === false && s.deny.ghxAdded.length > 0) {
        ctx.warn({
          code: 'INSTALL_DENY_LEGACY',
          message: `${s.settings} still has ${s.deny.ghxAdded.length} gh write deny rule(s) an earlier ghx install added; user scope relies on the hook, which enforces only in repos with .github/ghx.json. Re-run ghx install to remove them.`,
        });
      }
      for (const f of [s, s?.shared]) {
        if (f?.problem) {
          ctx.warn({
            code: 'INSTALL_SETTINGS_INVALID',
            message: `${f.problem} Claude Code may ignore this file, and ghx install${flag} refuses it until it parses.`,
          });
        }
      }
      if (s?.claudeMd.problem) {
        ctx.warn({
          code: 'INSTALL_CLAUDE_MD_INVALID',
          message: `${s.claudeMd.problem} ghx install${flag} and ghx uninstall${flag} refuse it until the markers are fixed.`,
        });
      }
      const shared = s?.shared;
      if (shared?.hook.installed && shared.hook.missingPaths.length > 0) {
        ctx.warn({
          code: 'INSTALL_HOOK_STALE',
          message: `The ghx hook in ${shared.settings} runs ${shared.hook.missingPaths.join(', ')}, which no longer exists; it fails open. ghx doesn't write that file: fix it by hand, or remove it and run ghx install --scope project.`,
        });
      }
    }

    return { ok: checks.every((c) => c.ok), gh, auth, git, config, checks, install };
  },
});
