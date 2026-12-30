import assert from 'node:assert/strict'
import { test } from 'node:test'
import { requireMergedPullRequest } from '../../scripts/release-coverage.mjs'

const merge = 'a'.repeat(40)
const plan = { sha: 'b'.repeat(40), tag: 'v1.2.3' }

test('accepts the PR merge commit or a release containing it', () => {
  for (const sha of [merge, plan.sha]) {
    requireMergedPullRequest(
      { ...plan, sha },
      12,
      { merged: true, merge_commit_sha: merge },
      (from, to) => {
        assert.deepEqual([from, to], [merge, sha])
        return true
      },
    )
  }
})

test('rejects open, closed without merge, and incomplete PR responses', () => {
  for (const pr of [{ merged: false, merge_commit_sha: merge }, { merged: true }, {}]) {
    assert.throws(() => requireMergedPullRequest(plan, 12, pr, () => true), /merged/)
  }
})

test('a prior checkpoint or already released tag cannot settle a later PR', () => {
  for (const extra of [{ resume: true }, { url: 'https://example.test/release' }]) {
    assert.throws(
      () =>
        requireMergedPullRequest(
          { ...plan, ...extra },
          12,
          { merged: true, merge_commit_sha: merge },
          () => false,
        ),
      /does not include PR #12/,
    )
  }
})
