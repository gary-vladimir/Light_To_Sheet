FROM python:3.11-slim

# FFmpeg does all video decoding; libglib is needed by OpenCV's wheels.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Ensure Python output is sent straight to logs (no buffering)
ENV PYTHONUNBUFFERED=1

# Install Python dependencies first (Docker layer caching)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy application code
COPY app.py .
COPY src/ src/
COPY templates/ templates/
COPY static/ static/

EXPOSE 8080

# Gunicorn configuration:
# - workers=1: one process, so uploads, progress streams and the in-memory
#   rate limiter all live in the same place
# - threads=8: a transcription holds one request open while it streams
#   progress; the rest keep the library, downloads and uploads responsive
# - timeout=900: 15 minutes, matching Cloud Run's request timeout
# - exec: run as PID 1 for proper signal handling on Cloud Run
#
# DEBUG must NOT be set here: it switches sign-in off.
CMD exec gunicorn \
    --bind 0.0.0.0:${PORT:-8080} \
    --worker-class gthread \
    --workers 1 \
    --threads 8 \
    --timeout 900 \
    app:app
