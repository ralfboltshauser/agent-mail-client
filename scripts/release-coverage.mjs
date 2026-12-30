// A resumed tag can predate the PR even though origin's default branch includes it.
export function requireMergedPullRequest(plan, number, pr, isAncestor) {
  const sha = pr.merge_commit_sha
  if (pr.merged !== true || typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error(`PR #${number} has no confirmed merged commit`)
  }
  if (!isAncestor(sha, plan.sha)) {
    const hint = plan.resume ? ' Resume the earlier release first, then retry with --pr.' : ''
    throw new Error(`${plan.tag} does not include PR #${number}.${hint}`)
  }
}
