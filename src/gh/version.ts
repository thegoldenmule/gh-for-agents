// `gh --version` parsing and comparison. MIN_GH_VERSION is the floor for the features ghx probes
// (doctor): it is set from the cli/cli release notes, not guessed.

export interface GhVersion {
  major: number;
  minor: number;
  patch: number;
  raw: string;
  date?: string;
}

export function parseGhVersion(stdout: string): GhVersion | undefined {
  const m = /gh version (\d+)\.(\d+)\.(\d+)(?:\S*)?(?:\s+\((\d{4}-\d{2}-\d{2})\))?/.exec(stdout);
  if (!m) return undefined;
  const v: GhVersion = {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    raw: `${m[1]}.${m[2]}.${m[3]}`,
  };
  if (m[4]) v.date = m[4];
  return v;
}

export function compareVersions(
  a: Pick<GhVersion, 'major' | 'minor' | 'patch'>,
  b: Pick<GhVersion, 'major' | 'minor' | 'patch'>,
): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export function versionAtLeast(v: GhVersion, min: string): boolean {
  const [major = 0, minor = 0, patch = 0] = min.split('.').map(Number);
  return compareVersions(v, { major, minor, patch }) >= 0;
}

/**
 * The floor for the features ghx probes (01 §8): `gh auth status --json` shipped in v2.81.0
 * (cli/cli#11544) and `gh pr checks --json` in v2.50.0 (cli/cli#9079), per the cli/cli release notes.
 */
export const MIN_GH_VERSION = '2.81.0';

/**
 * The first gh whose `gh api` takes `--allow-escape-sequences`: v2.97.0, the same release that began
 * refusing a raw (non-JSON) body carrying terminal escape sequences (cli/cli pkg/cmd/api/api.go at
 * v2.96.0 has neither). Older gh rejects the flag as unknown, so job-log capture passes it only from here.
 */
export const MIN_GH_ALLOW_ESCAPE_SEQUENCES = '2.97.0';
