#!/usr/bin/env bash
# Forced command for the GitHub staging or production deployment key.
set -euo pipefail
read -r -a request <<< "${SSH_ORIGINAL_COMMAND:-}"
[[ ${#request[@]} == 9 && ${request[0]} == sudo && ${request[1]} == -n &&
   ${request[2]} == /opt/f3-yeti-man/deploy.sh ]] || exit 2
exec /usr/bin/sudo -n /opt/f3-yeti-man/deploy.sh "${request[@]:3}"
