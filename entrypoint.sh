#!/bin/bash
set -e

# The two code keys live on the data volume, not in .env. Every credential the platform mints
# is derived from them (HMAC lookup + AES-GCM seal), so a key that changed between boots would
# retire every code in the database: the container would come up healthy and answer *unknown*
# for links that worked yesterday. The volume is the only thing that outlives a recreate, so
# that is where they are generated and kept. CODE_LOOKUPS_KEY / CODE_SEAL_KEY from outside win
# when set (an externally managed key); an absent one is generated once, never per boot,
# because src/codes.ts treats a missing key as a startup failure and a first deploy must not
# be the boot that invents a key nobody recorded.
gen_key() { # <env-name> <volume-file>
  local name="$1" file="$2"
  if [ -n "${!name}" ]; then
    printf '%s="%s"\n' "${name}" "${!name}" > "${file}.tmp"
    mv "${file}.tmp" "${file}"
    export "${name}"
    return 0
  fi
  if [ ! -s "${file}" ]; then
    printf '%s="%s"\n' "${name}" "$(openssl rand -hex 32)" > "${file}.tmp"
    mv "${file}.tmp" "${file}"
    echo "${name}: generated a new key into ${file}"
  fi
  # shellcheck disable=SC1090
  . "${file}"
  export "${name?}"
}

# Before the tunnel and before the schema push: a failure here must not leave a dead tunnel
# behind, and nothing can answer a code before the keys exist.
gen_key CODE_LOOKUPS_KEY /data/code-lookups.env
gen_key CODE_SEAL_KEY /data/code-seal.env
chmod 600 /data/code-lookups.env /data/code-seal.env

# The schema is pushed before the tunnel comes up, so a DB failure never leaves a dead
# tunnel behind and the push cannot interact with the tunnel's policy routing. `db push`
# is the migration: there is no hand-written SQL and no `migrate deploy` ceremony.
attempt=0
until ./node_modules/.bin/prisma db push --accept-data-loss; do
  attempt=$((attempt + 1))
  [ "$attempt" -ge 10 ] && echo "db push: giving up after ${attempt} attempts" && exit 1
  echo "db push failed (attempt ${attempt}/10), retrying in 5s"
  sleep 5
done

if [ -n "$WG_PRIVATE_KEY" ] && [ -n "$WG_PEER_PUBLIC_KEY" ] && [ -n "$WG_PEER_ENDPOINT" ]; then
  echo "wireguard: bringing up wg0"
  sed -e "s|__WG_PRIVATE_KEY__|${WG_PRIVATE_KEY}|g" \
      -e "s|__WG_ADDRESS__|${WG_ADDRESS:-10.99.0.253/32}|g" \
      -e "s|__WG_PEER_PUBLIC_KEY__|${WG_PEER_PUBLIC_KEY}|g" \
      -e "s|__WG_PEER_ALLOWEDIPS__|${WG_PEER_ALLOWEDIPS:-10.99.0.42/32}|g" \
      -e "s|__WG_PEER_ENDPOINT__|${WG_PEER_ENDPOINT}|g" \
      -e "s|__WG_PEER_PERSISTENT_KEEPALIVE__|${WG_PEER_PERSISTENT_KEEPALIVE:-25}|g" \
      /etc/wireguard/wg0.conf.template > /etc/wireguard/wg0.conf
  chmod 600 /etc/wireguard/wg0.conf
  wg-quick up wg0
  # Keep every locally-connected subnet on eth0: a route for them inside the pinned table
  # would be looked up there first, and anything the tunnel does not know about (the compose
  # bridge, the LAN) gets dropped instead of sent.
  ip -4 route show table main | awk '/scope link/ {print $1, $3}' | \
    while read -r net dev; do
      ip route replace "${net}" dev "${dev}" table 51820 2>/dev/null || true
    done
  wg show
else
  echo "wireguard: WG_* env unset, running without the tunnel"
fi

exec "$@"
