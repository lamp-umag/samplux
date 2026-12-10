#!/usr/bin/env bash
# One-time: creates the lab's Android signing key and stores it as GitHub secrets for
# .github/workflows/android.yml. Run it yourself, once, from the repo root:
#     bash scripts/android-signing-key.sh
# The key and its password never enter the repo. A backup copy stays in ~/.samplux-signing/:
# keep it safe (e.g. in the lab's password manager). If it is lost, a new key can be made, but
# phones must then uninstall the app once (sending their pending cases first).
set -euo pipefail
REPO="lamp-umag/samplux"
DIR="$HOME/.samplux-signing"
OPENSSL="$(command -v /opt/homebrew/bin/openssl || command -v openssl)"

if gh secret list -R "$REPO" | grep -q '^SAMPLUX_KEYSTORE_B64'; then
  echo "Ya existe SAMPLUX_KEYSTORE_B64 en $REPO. No hago nada (reemplazar la clave obliga a reinstalar la app)."
  exit 0
fi

mkdir -p "$DIR" && chmod 700 "$DIR"
umask 077
PW="$("$OPENSSL" rand -hex 24)"
"$OPENSSL" req -x509 -newkey rsa:3072 -nodes -days 10950 -subj "/CN=samplux LAMP UMAG/O=LAMP/C=CL" \
  -keyout "$DIR/key.pem" -out "$DIR/cert.pem" 2> /dev/null
"$OPENSSL" pkcs12 -export -name samplux -inkey "$DIR/key.pem" -in "$DIR/cert.pem" \
  -out "$DIR/samplux.p12" -passout "pass:$PW"
rm -f "$DIR/key.pem"
printf '%s' "$PW" > "$DIR/password.txt"

base64 < "$DIR/samplux.p12" | tr -d '\n' | gh secret set SAMPLUX_KEYSTORE_B64 -R "$REPO"
printf '%s' "$PW" | gh secret set SAMPLUX_KEYSTORE_PASSWORD -R "$REPO"

echo "Listo: secretos SAMPLUX_KEYSTORE_B64 y SAMPLUX_KEYSTORE_PASSWORD guardados en $REPO."
echo "Respaldo de la clave: $DIR (guárdalo en un lugar seguro)."
