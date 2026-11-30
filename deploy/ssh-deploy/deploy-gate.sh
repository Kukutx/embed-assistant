#!/usr/bin/env bash
# SSH forced command for deploy keys: a key that has it can run the actions in /etc/deploy-gate/ and nothing else
# (no shell, no file copies, no port forwarding). One server can host several apps, one action each.
#
#   ssh deploy@server <action> [argument]        e.g.  ssh deploy@server embed-assistant 1.0.32
#
# /etc/deploy-gate/<action> is an executable owned by root; it runs as root (sudo) with the one argument.
# Setup: see README.md next to this file.
set -euo pipefail
read -r -a words <<<"${SSH_ORIGINAL_COMMAND:-}"
action=${words[0]:-}
arg=${words[1]:-}
if [[ ${#words[@]} -gt 2 || ! $action =~ ^[a-z0-9][a-z0-9-]{0,63}$ || ( -n $arg && ! $arg =~ ^[A-Za-z0-9._-]{1,64}$ ) ]]; then
  echo "usage: <action> [argument]" >&2
  exit 2
fi
target=/etc/deploy-gate/$action
if [[ ! -f $target || ! -x $target || $(stat -c %u "$target") != 0 ]]; then
  echo "unknown action: $action" >&2
  exit 2
fi
exec sudo -n "$target" ${arg:+"$arg"}
