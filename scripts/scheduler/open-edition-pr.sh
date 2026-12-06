#!/usr/bin/env bash
set -euo pipefail

edition_date=${1:?Missing edition date}
if [[ ! "$edition_date" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    printf 'Invalid edition date: %s\n' "$edition_date" >&2
    exit 1
fi
if [[ ${GITHUB_REF:-} != refs/heads/main ]]; then
    printf 'Edition pull requests must originate from the default branch (main).\n' >&2
    exit 1
fi

repository=${GITHUB_REPOSITORY:?Missing GitHub repository}
branch="ai/edition-$edition_date"
ref="refs/heads/$branch"
edition_path="editions/edition_$edition_date"

find_pull_request() {
    gh pr list --repo "$repository" --base main --head "$branch" --state all \
        --json isCrossRepository,state,url \
        --jq '.[] | select((.isCrossRepository | not) and (.state == "OPEN" or .state == "MERGED")) | .url'
}

existing_pr=$(find_pull_request)
if [[ -n "$existing_pr" ]]; then
    printf 'Edition pull request already open: %s\n' "$existing_pr"
    exit 0
fi
if [[ -z $(git status --porcelain -- "$edition_path") ]]; then
    printf 'No changes for edition %s.\n' "$edition_date"
    exit 0
fi
if ! git diff --cached --quiet; then
    printf 'Refusing to commit an already populated index.\n' >&2
    exit 1
fi
remote_head=$(git ls-remote --heads origin "$ref")
if [[ -n "$remote_head" ]]; then
    printf 'Remote branch %s already exists without an open pull request; refusing to overwrite it.\n' "$branch" >&2
    exit 1
fi

title="📝 docs(edition): Publish daily brief for $edition_date"
git switch -c "$branch"
git add -- "$edition_path"
git -c user.name='github-actions[bot]' \
    -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit -m "$title"
commit=$(git rev-parse HEAD)
git push origin "HEAD:$ref"

if gh pr create --repo "$repository" --base main --head "$branch" --title "$title" \
    --body "The Daily Edition workflow passed publication acceptance for $edition_date. Review the generated edition before merging."; then
    exit 0
fi

existing_pr=$(find_pull_request)
if [[ -n "$existing_pr" ]]; then
    printf 'Edition pull request already open: %s\n' "$existing_pr"
    exit 0
fi

git push --force-with-lease="$ref:$commit" origin ":$ref"
printf 'Could not open the edition pull request. Confirm that GitHub Actions can create pull requests.\n' >&2
exit 1
