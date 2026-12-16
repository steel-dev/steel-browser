#!/bin/sh
set -e

# Refuse to start without a real key: an empty or default key would leave the
# browser open to anyone who can reach these ports.
if [ -z "$STEEL_API_KEY" ] || [ "$STEEL_API_KEY" = "change-me-to-a-strong-secret-key" ]; then
    echo "ERROR: set STEEL_API_KEY (for example: openssl rand -hex 32)." >&2
    exit 1
fi

# The key is written into the nginx config, so keep it to characters that are
# safe there and long enough to resist guessing.
case "$STEEL_API_KEY" in
    *[!A-Za-z0-9_-]*)
        echo "ERROR: STEEL_API_KEY may only contain letters, digits, '-' and '_'." >&2
        exit 1
        ;;
esac
if [ "${#STEEL_API_KEY}" -lt 32 ]; then
    echo "ERROR: STEEL_API_KEY must be at least 32 characters." >&2
    exit 1
fi

envsubst '${STEEL_API_KEY}' < /etc/nginx/auth.conf.template > /etc/nginx/auth.conf
chmod 600 /etc/nginx/auth.conf

echo "Steel gateway: API key required on the API (3000), CDP (9223) and UI (5173)."
exec nginx -g 'daemon off;'
