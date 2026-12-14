#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ -f .env.local ]]; then
    set -a
    source .env.local
    set +a
fi
if [[ ! -x .venv/bin/python ]]; then
    echo '请先在 ai-service 下执行 uv sync --locked --python 3.12。' >&2
    exit 1
fi
# 与远程政策问答分开启动。私库不复用外部模型、向量服务或公共图连接。
if [[ "${1:-}" == "--library" ]]; then
    umask 077
    export YIXUN_LIBRARY_DIR="${YIXUN_LIBRARY_DIR:-$PWD/../data/private-knowledge}"
    export YIXUN_AI_API_KEY="${POLICY_LIBRARY_SERVICE_KEY:-${YIXUN_AI_API_KEY:-}}"
    export YIXUN_AI_PORT="${YIXUN_LIBRARY_PORT:-21892}"
    export YIXUN_AI_RETRIEVAL=lexical YIXUN_AI_GENERATION_URL='' YIXUN_GRAPH_URL=''
fi
# 默认仅监听本机；内部鉴权密钥仍由应用启动时强制检查。
exec "$PWD/.venv/bin/python" -m uvicorn yixun_ai.app:create_app --factory \
    --host 127.0.0.1 --port "${YIXUN_AI_PORT:-8091}" --no-access-log
