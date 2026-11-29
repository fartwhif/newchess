#!/bin/bash
set -e

# The schema is pushed before the tunnel comes up, so a DB failure never leaves a dead
# tunnel behind and the push cannot interact with the tunnel's policy routing. `db push`
# is the migration: there is no hand-written SQL and no `migrate deploy` ceremony.
attempt=0
until ./node_modules/.bin/prisma db push --skip-generate --accept-data-loss; do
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
