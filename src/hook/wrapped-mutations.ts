// The GraphQL mutations ghx has a command for, shared by the write rule (writes.ts) and the allowWrites
// grammar (allow.ts), which refuses to list them.

/**
 * GraphQL mutations ghx has a command for, and that command: the hook denies them in every mode, as it
 * does `gh pr merge` and `gh api -X PUT …/merge`.
 */
export const WRAPPED_MUTATIONS: ReadonlyMap<string, string> = new Map([
  ['mergePullRequest', 'pr merge'],
  ['enablePullRequestAutoMerge', 'pr merge'],
  ['enqueuePullRequest', 'pr merge'],
  ['createPullRequest', 'pr create'],
  ['updatePullRequest', 'pr edit'],
  ['markPullRequestReadyForReview', 'pr ready'],
  ['convertPullRequestToDraft', 'pr ready'],
  ['addComment', 'pr comment'],
  ['closePullRequest', 'pr comment'],
  ['addPullRequestReview', 'pr review'],
  ['submitPullRequestReview', 'pr review'],
  ['addPullRequestReviewComment', 'pr review'],
  ['addPullRequestReviewThread', 'pr review'],
  ['resolveReviewThread', 'pr resolve'],
]);
