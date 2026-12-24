#!/bin/sh
# Copy the fixture blobs to $1, with a real 32x32 PNG in place of every blob
# that the fixtures label image/png: V1 cannot make previews of the placeholders.
# V1 and V2 both run this, so both read the same bytes. media.sql matches the
# database rows to these bytes.
set -eu
# Once per container: a restart must not overwrite later uploads.
[ ! -e "$1.seeded" ] || exit 0
mkdir -p "$1"
cp -r /fixtures/. "$1"/
echo iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mMw7gilKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAAarQD0WDO8NAAAAAElFTkSuQmCC |
  base64 -d >/tmp/placeholder.png
# The two other blobs are audio and text. A new non-image fixture blob would be
# overwritten here, and the V2 capture would then stop on its checksum.
find "$1" -type f ! -name placeaudio01 ! -name orphanblob01 \
  -exec cp /tmp/placeholder.png {} \;
touch "$1.seeded"
