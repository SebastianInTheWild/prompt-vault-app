#!/bin/sh
set -eu

if [ -z "${REPO_URL:-}" ]; then
  echo "REPO_URL ist Pflicht." >&2
  exit 1
fi

REPO_DIR=/data/repo
mkdir -p /data

git config --global user.name "${GIT_USER_NAME:-Prompt Vault}"
git config --global user.email "${GIT_USER_EMAIL:-prompt-vault@localhost}"
git config --global --add safe.directory "$REPO_DIR"

if [ ! -d "$REPO_DIR/.git" ]; then
  git clone "$REPO_URL" "$REPO_DIR"
fi

git -C "$REPO_DIR" remote set-url origin "$REPO_URL"
mkdir -p "$REPO_DIR/prompts"

exec "$@"
