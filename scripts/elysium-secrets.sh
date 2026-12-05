#!/usr/bin/env bash
# Copies the Elysium indexer's secrets from the gitignored local files into Cloudflare (rushr-indexer-elysium).
# Values are piped straight into wrangler and never printed. Run it yourself: ./scripts/elysium-secrets.sh
# Add --trading to also set the Elysium RPC on the home indexer and the web app (needed for Elysium trading).
set -euo pipefail
cd "$(dirname "$0")/../apps/indexer"
export PATH="$HOME/.nvm/versions/node/v24.17.0/bin:$PATH"

value() { # <NAME> <file>
  local v
  v=$(sed -n "s/^$1=//p" "$2" | head -1 | tr -d '"')
  if [ -z "$v" ]; then echo "missing $1 in $2" >&2; exit 1; fi
  printf '%s' "$v"
}

# Elysium's own indexer (rushr-indexer-elysium).
value RPC_URL .dev.vars.elysium | pnpm exec wrangler secret put RPC_URL --env elysium
value DATABASE_URL .dev.vars.elysium.prod | pnpm exec wrangler secret put DATABASE_URL --env elysium
value ADMIN_TOKEN .dev.vars.elysium.prod | pnpm exec wrangler secret put ADMIN_TOKEN --env elysium

# Elysium trading (--trading): the home indexer (rushr-indexer) verifies Elysium trades in its ledger, and the web app's
# RPC proxy (rushr-web) serves Elysium for quotes and sends. Same Alchemy endpoint, under the names those workers read.
if [ "${1:-}" = "--trading" ]; then
  value RPC_URL .dev.vars.elysium | pnpm exec wrangler secret put ELYSIUM_RPC_URL
  (cd ../web && value RPC_URL ../indexer/.dev.vars.elysium | pnpm exec wrangler secret put RPC_URL_ELYSIUM)
fi
echo "Elysium secrets set."
