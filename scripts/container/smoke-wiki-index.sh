#!/usr/bin/env bash
# Smoke test of the wiki indexer inside the real image, without network.
# Usage: scripts/container/smoke-wiki-index.sh <image> <model-dir>
#   <model-dir> is a host folder holding onnx/model_int8.onnx and tokenizer.json. It is copied first:
#   the copy is what gets mounted (with a relabel), so the live model volume is never relabelled.
set -euo pipefail

IMAGE="${1:?usage: smoke-wiki-index.sh <image> <model-dir>}"
MODEL_DIR="${2:?usage: smoke-wiki-index.sh <image> <model-dir>}"
PODMAN="${PODMAN:-podman}"

COPY_DIR="$(mktemp -d)"
trap 'rm -rf "$COPY_DIR"' EXIT
cp -R "${MODEL_DIR}/." "$COPY_DIR/"
chmod -R a+rX "$COPY_DIR"

"$PODMAN" run --rm --network none \
  -e LLM_WIKI_BATCH_SIZE=4 \
  -e LLM_WIKI_OFFLINE=1 \
  -v "${COPY_DIR}:/model:ro,Z" \
  --entrypoint /bin/sh \
  "$IMAGE" -c '
set -eu
PY=/opt/llm-wiki-index/bin/python
SCRIPT=/app/config/pi/skills/llm-wiki/scripts/wiki_index.py
ROOT=$(mktemp -d)
mkdir -p "$ROOT/wiki/articles" "$ROOT/db"
printf "# Artigo sintetico\n\n## Texto\n\nTexto sintetico para o teste de fumo do indice da wiki, sem rede.\n\n## Outro\n\nSegundo paragrafo sintetico com mais de quarenta caracteres.\n" > "$ROOT/wiki/articles/art-1.md"
"$PY" -V | grep -E "^Python 3\.13\."
"$PY" -I "$SCRIPT" index --root "$ROOT" --model-dir /model --offline
"$PY" -I "$SCRIPT" status --root "$ROOT" --json | grep -q current
node --input-type=module -e "
import { DatabaseSync } from \"node:sqlite\"
const db = new DatabaseSync(process.argv[1], { readOnly: true })
const meta = Object.fromEntries(db.prepare(\"SELECT key, value FROM meta\").all().map((r) => [r.key, r.value]))
const expected = { schema_version: \"1\", chunker_version: \"1\", model: \"Xenova/multilingual-e5-small\", dimensions: \"384\", query_prefix: \"query: \", passage_prefix: \"passage: \" }
for (const [k, v] of Object.entries(expected)) if (meta[k] !== v) throw new Error(\"meta mismatch: \" + k)
const rows = db.prepare(\"SELECT length(vector) AS n FROM sections\").all()
if (rows.length === 0 || rows.some((r) => r.n !== 1536)) throw new Error(\"unexpected vectors\")
console.log(\"smoke ok:\", rows.length, \"sections\")
" "$ROOT/db/wiki-index.sqlite"
'
