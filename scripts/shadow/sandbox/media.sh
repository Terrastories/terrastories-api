#!/bin/sh
# Copy the fixture blobs to $1, with a real 32x32 PNG in place of every blob
# that the fixtures label image/png: V1 cannot make previews of the placeholders.
# Each such blob gets its own PNG (a solid colour that differs per blob id,
# and a tEXt chunk naming the id), so the four media of story 1002 (blobs
# 103, 100, 111 and 101) all differ in bytes and a wrong order is visible to
# the comparison's byte check on sampled media. media.sql holds the size and
# base64 MD5 of each PNG, by blob id; a key below is a blob id in
# tests/fixtures/rails/data.sql and edge-data.sql.
# V1 and V2 both run this, so both read the same bytes.
set -eu
# Once per container: a restart must not overwrite later uploads.
[ ! -e "$1.seeded" ] || exit 0
mkdir -p "$1"
cp -r "${MEDIA_FIXTURES:-/fixtures}/." "$1"/
files=$(mktemp)
find "$1" -type f >"$files"
while IFS= read -r file; do
  png=
  case $(basename "$file") in
    # The two other blobs are audio and text.
    placeaudio01 | orphanblob01) continue ;;
    storymedia01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwMB3CbncAAAAqSURBVHjaY0iZXUJTxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsAm1rMTLA7BSIAAAAASUVORK5CYII=' ;; # blob 100
    placephoto01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwMWrFXuEAAAApSURBVHja7c1BCQAACASwK2soTWsKH8Jg/6WmT0UgEAgEAoFAIBB8CRZ/6WBbHtLsBAAAAABJRU5ErkJggg==' ;; # blob 101
    spkrphoto01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwM4TLP80AAAAqSURBVHja7c1BCQAACASwa2sl+1nEFD6Ewf5L9ZyKQCAQCAQCgUAg+BIsSQeIatEuZwoAAAAASUVORK5CYII=' ;; # blob 103
    userphoto01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwNBqvqm4AAAAqSURBVHjaY8iYzkFTxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsAwfQcPVGmbGEAAAAASUVORK5CYII=' ;; # blob 104
    commdisp01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwNW2omvgAAAAqSURBVHjaY8icpktTxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsApoOwPTWFrVQAAAAASUVORK5CYII=' ;; # blob 105
    commbgimg01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwNvShy0IAAAAqSURBVHjaY8iaGkRTxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsAixJETMivCIYAAAAASUVORK5CYII=' ;; # blob 106
    sponsorlogo1) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwN4Om+9QAAAAqSURBVHjaY8ieUk5TxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsAb6HYTN74YXMAAAAASUVORK5CYII=' ;; # blob 107
    sponsorlogo2) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwOBMZ5kUAAAAqSURBVHja7c0xDQAACAOwCcYNL2JRwUHSpH9TPaciEAgEAoFAIBAIvgQLVDBsW0izZjcAAAAASUVORK5CYII=' ;; # blob 108
    sponsorlogo3) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADEwOWQe1tMAAAAqSURBVHja7c1BCQAACASwK2wZG9nMFD6Ewf5L9ZyKQCAQCAQCgUAg+BIsOL8AamM7rWgAAAAASUVORK5CYII=' ;; # blob 109
    staticmap01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADExMATZXzYAAAAqSURBVHja7c1BCQAACASwS2wXS5rDFD6Ewf5L9ZyKQCAQCAQCgUAg+BIsHU6Uaogo09kAAAAASUVORK5CYII=' ;; # blob 110
    sharedblob01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADExMXPeb6AAAAAqSURBVHjaY8ifwE1TxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsAljsoPRBpvtsAAAAASUVORK5CYII=' ;; # blob 111
    variantblob1) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADExM53QDowAAAAqSURBVHjaYyjsC6UpYhi1YNSCUQtGLRi1YNSCUQtGLRi1YNSCUQuGigUAX1lQTMvlYRgAAAAASUVORK5CYII=' ;; # blob 113
    sierraimg01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADExNAO0my8AAAAqSURBVHjaYyjqraIpYhi1YNSCUQtGLRi1YNSCUQtGLRi1YNSCUQuGigUAQ+jkTIXFe9MAAAAASUVORK5CYII=' ;; # blob 114
    previewimg01) png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACHRFWHRCbG9iADExNXSzq7kAAAAqSURBVHjaYyjumU9TxDBqwagFoxaMWjBqwagFoxaMWjBqwagFoxYMFQsAKHd4W8pR4gsAAAAASUVORK5CYII=' ;; # blob 115
    # A new fixture file has no PNG here. Fail instead of leaving its
    # placeholder: its row would then need its own PNG and media.sql row.
    *) echo "media.sh: no PNG for fixture file $(basename "$file")" >&2; exit 1 ;;
  esac
  printf %s "$png" | base64 -d >"$file"
done <"$files"
touch "$1.seeded"
