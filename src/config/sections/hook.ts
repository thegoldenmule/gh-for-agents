// `hook` (docs/agents/hooks.md): settings for the Claude Code PreToolUse hook. allowWrites lists the raw
// GitHub writes the hook lets through in this repo: a gh api REST write ("PUT repos/{owner}/{repo}/pulls/
// {number}/update-branch"), a GraphQL mutation ("mutation addLabelsToLabelable") or a gh command it stops
// ("gh run cancel"). Writes ghx wraps (gh pr merge, …) are denied whatever it says. The hook reads this
// key itself, without zod (src/hook/allow.ts, which owns the grammar), and drops entries it cannot parse.
import { z } from 'zod';
import { parseAllowEntry } from '../../hook/allow.ts';

const AllowText = z
  .string()
  .min(1)
  .superRefine((text, ctx) => {
    const e = parseAllowEntry(text);
    if (typeof e === 'string') ctx.addIssue({ code: 'custom', message: e });
  })
  .describe(
    'A write the hook lets through: "<METHOD> <path>" (POST, PUT, PATCH or DELETE; {name} or * stands for one segment; repos/{owner}/{repo}/…, not repositories/<id>/…), "mutation <name>" or "gh <group> <verb>" (group pr, issue, run or workflow)',
  );

export const AllowWrite = z.union([
  AllowText,
  z.strictObject({ write: AllowText, reason: z.string().min(1).describe('Why this write is allowed') }),
]);

export const HookSection = z.strictObject({
  allowWrites: z
    .array(AllowWrite)
    .optional()
    .describe(
      'Raw GitHub writes the PreToolUse hook lets through in this repo, besides reads. Default: none, so every gh api write, GraphQL mutation and gh pr, issue, run or workflow command that does not only read, and that ghx does not wrap, follows GHX_HOOK_MODE.',
    ),
});
