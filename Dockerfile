FROM python:3.11-slim

# FFmpeg does all video decoding; libglib is needed by OpenCV's wheels.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Ensure Python output is sent straight to logs (no buffering)
ENV PYTHONUNBUFFERED=1

# Install Python dependencies first (Docker layer caching), and make the bytecode
# of everything, Python's own library included: the base image comes without, and
# every start would compile it anew. "unchecked-hash" has Python use it whatever
# the image did to the files' times. (Python may grumble about a few files that
# nobody loads; the last step below would notice if somebody did.)
COPY requirements.txt .
RUN pip install --no-cache-dir --no-compile -r requirements.txt \
    && (python -m compileall -qq --invalidation-mode unchecked-hash /usr/local/lib/python3.11 || true)

# Copy application code
COPY app.py start.sh ./
COPY src/ src/
COPY templates/ templates/
COPY static/ static/

# Do now what a start would otherwise do: compile our own code, work out the
# version of the page, and find out which files are needed (see start.sh). The
# last one loads everything there is, so with a library missing or broken the
# build stops here.
RUN python -m compileall -q --invalidation-mode unchecked-hash app.py src \
    && python -m src.page \
    && python -m src.headstart > files.txt

EXPOSE 8080

# DEBUG must NOT be set here: it switches sign-in off.
CMD ["sh", "start.sh"]
