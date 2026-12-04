#!/usr/bin/env bash
# Copies the Elysium indexer's secrets from the gitignored local files into Cloudflare (rushr-indexer-elysium).
# Values are piped straight into wrangler and never printed. Run it yourself: ./scripts/elysium-secrets.sh
set -euo pipefail
cd "$(dirname "$0")/../apps/indexer"
export PATH="$HOME/.nvm/versions/node/v24.17.0/bin:$PATH"

put() { # <NAME> <file>
  local v
  v=$(sed -n "s/^$1=//p" "$2" | head -1 | tr -d '"')
  if [ -z "$v" ]; then echo "missing $1 in $2" >&2; exit 1; fi
  printf '%s' "$v" | pnpm exec wrangler secret put "$1" --env elysium
}

put RPC_URL .dev.vars.elysium
put DATABASE_URL .dev.vars.elysium.prod
put ADMIN_TOKEN .dev.vars.elysium.prod
echo "Elysium secrets set."
