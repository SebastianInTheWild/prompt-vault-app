#!/bin/sh
set -eu

# Daten-Repo (Clone, Identität, Token) richtet die App selbst ein, siehe Einstellungen in der Web-Oberfläche.
# Hier nur: Git soll das Volume auch dann akzeptieren, wenn es einem anderen Benutzer gehört.
git config --global --add safe.directory '*'
export GIT_TERMINAL_PROMPT=0

exec "$@"
