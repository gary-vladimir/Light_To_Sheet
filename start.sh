#!/bin/sh
# How the container starts.
#
# On Cloud Run a file is fetched over the network when it is first read, and
# Python reads its modules one by one. So they are read beforehand, many at a
# time, in the order in which they will be needed (files.txt is made while the
# container is built, see src/headstart.py). Nothing waits for this, and nothing
# is lost if it fails.
{ xargs -n 16 -P 16 cat < files.txt > /dev/null 2>&1; true; } &

# - workers 1: one process, so uploads, progress streams and the in-memory rate
#   limiter all live in the same place
# - threads 40: every open request keeps one, and hearing how a video is read takes
#   minutes. Some belong to phones that are long gone (src/patience.py, src/work.py).
#   When none is left, nobody gets the page. They mostly wait, which costs little:
#   40 of them take about 25 MB more than 8
# - keep-alive 0: each connection carries one request. So what is left of a request
#   that was refused can't be mistaken for the next one, and Google never sends one
#   into a connection that is being closed here at that moment
# - timeout 0: Cloud Run ends requests that take too long. Between requests it
#   gives the app hardly any processor time, which gunicorn would mistake for a
#   worker that hangs
# - no control socket: nobody uses it, and it takes loading
# - no --worker-tmp-dir: that is for slow disks, and here the disk is memory
# - not --preload: the port would only open once the app is loaded, and Cloud Run
#   hands over the first request when the port is open
# - exec: gunicorn takes the place of this script and gets Cloud Run's signals
exec gunicorn \
    --bind "0.0.0.0:${PORT:-8080}" \
    --worker-class gthread \
    --workers 1 \
    --threads 40 \
    --keep-alive 0 \
    --timeout 0 \
    --no-control-socket \
    app:app
