#!/usr/bin/env bash
set -euo pipefail

if [[ -z ${AUTODEPLOY_COPY+x} ]]; then
  cp -- "$0" /run/disco-autodeploy.sh
  exec env AUTODEPLOY_COPY=1 /bin/bash /run/disco-autodeploy.sh "$@"
fi

REPO_URL="${REPO_URL:-git@github.com:wetwarehq/disco-.git}"
BRANCH="${BRANCH:-main}"
STATE_DIR="${STATE_DIR:-/var/lib/disco-autodeploy}"
DEPLOY_KEY="${DEPLOY_KEY:-/etc/disco/deploy_key}"
KNOWN_HOSTS="${KNOWN_HOSTS:-/etc/disco/github_known_hosts}"
LOCK_FILE="${AUTODEPLOY_LOCK_FILE:-/run/disco-autodeploy.lock}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8787/}"

exec 9>"$LOCK_FILE"
flock -n 9 || exit 0

if [[ "$STATE_DIR" == "/" ]]; then
  printf '%s\n' 'autodeploy: STATE_DIR must not be /' >&2
  exit 1
fi

export GIT_SSH_COMMAND="ssh -i $DEPLOY_KEY -o IdentitiesOnly=yes -o UserKnownHostsFile=$KNOWN_HOSTS -o StrictHostKeyChecking=yes"
mkdir -p -- "$STATE_DIR"

mirror="$STATE_DIR/repo.git"
src="$STATE_DIR/src"
if [[ ! -d "$mirror" ]]; then
  git clone --quiet --bare "$REPO_URL" "$mirror"
fi

if ! git check-ref-format "refs/heads/$BRANCH"; then
  printf 'autodeploy: invalid branch: %s\n' "$BRANCH" >&2
  exit 1
fi
git -C "$mirror" fetch --quiet origin "+refs/heads/$BRANCH:refs/heads/$BRANCH"
target="$(git -C "$mirror" rev-parse --verify "refs/heads/$BRANCH")"

deployed=''
failed=''
if [[ -f "$STATE_DIR/deployed" ]]; then
  IFS= read -r deployed < "$STATE_DIR/deployed" || true
fi
if [[ -f "$STATE_DIR/failed" ]]; then
  IFS= read -r failed < "$STATE_DIR/failed" || true
fi
if [[ "$target" == "$deployed" || "$target" == "$failed" ]]; then
  exit 0
fi

if [[ -n "$deployed" ]]; then
  printf 'autodeploy: %s -> %s\n' "$deployed" "$target"
else
  printf 'autodeploy: none -> %s\n' "$target"
fi

health_check() {
  local attempt
  for ((attempt = 0; attempt < 60; attempt += 1)); do
    local code
    code="$(curl -sS -o /dev/null --connect-timeout 2 --max-time 5 -w '%{http_code}' "$HEALTH_URL" 2>/dev/null || true)"
    if systemctl is-active --quiet disco && [[ "$code" =~ ^[1-5][0-9][0-9]$ ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

deploy_revision() {
  local revision="$1"
  rm -rf -- "$src"
  mkdir -p -- "$src"
  if ! git -C "$mirror" archive "$revision" | tar -x -C "$src"; then
    printf 'autodeploy: archive failed for %s\n' "$revision" >&2
    return 1
  fi
  if ! (cd "$src" && /bin/bash deploy/install.sh); then
    printf 'autodeploy: install failed for %s\n' "$revision" >&2
    return 1
  fi
  if ! health_check; then
    printf 'autodeploy: health check failed for %s\n' "$revision" >&2
    return 1
  fi
}

write_revision() {
  local path="$1"
  local revision="$2"
  local tmp="$path.tmp"
  printf '%s\n' "$revision" > "$tmp"
  mv -f -- "$tmp" "$path"
}

if ! deploy_revision "$target"; then
  write_revision "$STATE_DIR/failed" "$target"
  printf 'autodeploy: deployment failed for %s\n' "$target" >&2
  if [[ -n "$deployed" ]]; then
    printf 'autodeploy: rolling back to %s\n' "$deployed"
    if deploy_revision "$deployed"; then
      printf 'autodeploy: rollback succeeded at %s\n' "$deployed"
    else
      printf 'autodeploy: rollback failed at %s\n' "$deployed" >&2
    fi
  else
    printf '%s\n' 'autodeploy: no deployed revision to roll back to' >&2
  fi
  exit 1
fi

write_revision "$STATE_DIR/deployed" "$target"
rm -f -- "$STATE_DIR/failed"
printf 'autodeploy: deployed %s\n' "$target"
