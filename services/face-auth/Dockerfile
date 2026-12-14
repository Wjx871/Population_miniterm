FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    FACE_AUTH_MODEL_DIR=/models \
    OMP_NUM_THREADS=2 \
    OPENBLAS_NUM_THREADS=2 \
    MKL_NUM_THREADS=2 \
    FACE_AUTH_ORT_INTRA_OP_THREADS=2 \
    FACE_AUTH_ORT_INTER_OP_THREADS=1 \
    FACE_AUTH_MAX_INFLIGHT=2

# The official 3.11-slim tag uses Debian trixie.
RUN apt-get update \
    && apt-get install -y --no-install-recommends libglib2.0-0t64 libgomp1 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 app \
    && useradd --no-create-home -u 10001 -g 10001 app \
    && mkdir -p /models
WORKDIR /srv/face-auth
COPY requirements.txt .
RUN python -m pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY app/ ./app/
USER 10001:10001
EXPOSE 8870
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8870", "--workers", "1", "--no-access-log"]
