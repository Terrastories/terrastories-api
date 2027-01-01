#!/usr/bin/env python3
"""Synthetic offline map and URL check for field-kit-compose-check.sh.

fixture <dir>  writes <dir>/tiles as an operator would fill it: one synthetic
    map and style, plus broken and half-copied files that must not be served.
    No real map data.
check <origin> [--no-raster] [curl options...]   follows every URL tileserver
    generates for that data through nginx, sending spoofed forwarding headers:
    each must stay under <origin>/tiles/, answer 200 and carry the right cache
    headers. --no-raster skips rendering a tile: a second render in the same
    container can exceed the kit's tileserver memory limit.
"""

import base64
import gzip
import json
import os
import sqlite3
import subprocess
import sys

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as file:
        file.write(data)


def fixture(out):
    tiles = os.path.join(out, "tiles")
    os.makedirs(os.path.join(tiles, "mbtiles"))
    db = sqlite3.connect(os.path.join(tiles, "mbtiles", "synthetic.mbtiles"))
    db.execute("create table metadata (name text, value text)")
    db.execute(
        "create table tiles (zoom_level int, tile_column int, tile_row int, tile_data blob)"
    )
    db.executemany(
        "insert into metadata values (?, ?)",
        [
            ("name", "synthetic"),
            ("format", "pbf"),
            ("minzoom", "0"),
            ("maxzoom", "0"),
            ("bounds", "-180,-85,180,85"),
            ("center", "0,0,0"),
            ("json", '{"vector_layers":[{"id":"a","fields":{}}]}'),
        ],
    )
    # One vector tile holding one empty layer named "a".
    tile = gzip.compress(bytes.fromhex("1a0878020a0161288020"))
    db.execute("insert into tiles values (0, 0, 0, ?)", (tile,))
    db.commit()
    db.close()

    # Files that must be left out without stopping the map above.
    mbtiles = os.path.join(tiles, "mbtiles")
    write(os.path.join(mbtiles, "broken.mbtiles"), b"not a database" * 100)
    half = os.path.join(mbtiles, "half.mbtiles")
    with open(os.path.join(mbtiles, "synthetic.mbtiles"), "rb") as file:
        write(half, file.read())
    db = sqlite3.connect(half)
    db.executemany(
        "insert into tiles values (1, ?, 0, zeroblob(20000))", [(0,), (1,)]
    )
    db.commit()
    db.close()
    os.truncate(half, os.path.getsize(half) - 4096)
    write(os.path.join(tiles, "styles", "broken", "style.json"), b'{"version": 8,')
    orphan = {"version": 8, "sources": {"s": {"type": "vector"}}, "layers": []}
    orphan["sources"]["s"]["url"] = "mbtiles://{half}"
    write(
        os.path.join(tiles, "styles", "orphan", "style.json"),
        json.dumps(orphan).encode(),
    )

    for name in ("syn", "syn@2x"):
        write(os.path.join(tiles, "sprites", name + ".png"), PNG)
        write(os.path.join(tiles, "sprites", name + ".json"), b"{}")
    write(os.path.join(tiles, "fonts", "Test Regular", "0-255.pbf"), b"\x0a\x00")
    style = {
        "version": 8,
        "name": "syn",
        "sources": {"s": {"type": "vector", "url": "mbtiles://{synthetic}"}},
        "sprite": "syn",
        "glyphs": "{fontstack}/{range}.pbf",
        "layers": [
            {"id": "bg", "type": "background", "paint": {"background-color": "#000"}},
            # tileserver only serves the fonts its styles name.
            {
                "id": "label",
                "type": "symbol",
                "source": "s",
                "source-layer": "a",
                "layout": {"text-field": "a", "text-font": ["Test Regular"]},
            },
        ],
    }
    write(os.path.join(tiles, "styles", "syn", "style.json"), json.dumps(style).encode())

    # The container user is not the user who runs this.
    subprocess.run(["chmod", "-R", "a+rX", out], check=True)


def check(origin, curl_options):
    prefix = origin + "/tiles/"
    raster = "--no-raster" not in curl_options
    curl_options = [option for option in curl_options if option != "--no-raster"]
    # nginx must not let a client choose the URLs tileserver generates.
    for header in (
        "X-Forwarded-Host: spoofed.invalid",
        "X-Forwarded-Port: 6666",
        "X-Forwarded-Path: /spoofed",
        "X-Forwarded-Proto: " + ("http" if origin.startswith("https:") else "https"),
        "X-Forwarded-Protocol: " + ("http" if origin.startswith("https:") else "https"),
    ):
        curl_options += ["-H", header]

    def get(url):
        if not url.startswith(prefix):
            sys.exit(f"tile URL check: {url} is not under {prefix}")
        for placeholder, value in (
            ("{z}", "0"),
            ("{x}", "0"),
            ("{y}", "0"),
            ("{fontstack}", "Test%20Regular"),
            ("{range}", "0-255"),
        ):
            url = url.replace(placeholder, value)
        result = subprocess.run(
            ["curl", "-gsSi", "--max-time", "60", *curl_options, "-w", "\n%{http_code}", url],
            capture_output=True,
        )
        response, _, status = result.stdout.rpartition(b"\n")
        head, _, body = response.partition(b"\r\n\r\n")
        if result.returncode != 0 or status != b"200":
            sys.exit(
                f"tile URL check: {url} answered {status.decode()} {result.stderr.decode()}"
            )
        headers = head.decode().lower()
        cache = "no-cache" if url.endswith(".json") else "max-age=2592000"
        for expected in ("cache-control: " + cache, "x-content-type-options: nosniff"):
            if expected not in headers:
                sys.exit(f"tile URL check: {url} lacks '{expected}'")
        return body

    listed = json.loads(get(prefix + "styles.json"))
    sources = json.loads(get(prefix + "data.json"))
    found = [sorted(item["id"] for item in items) for items in (listed, sources)]
    if found != [["syn"], ["synthetic"]]:
        sys.exit(f"tile URL check: served styles and data are {found}")
    style = json.loads(get(listed[0]["url"]))
    tilejsons = [
        json.loads(get(style["sources"]["s"]["url"])),
        json.loads(get(prefix + "data/synthetic.json")),
        json.loads(get(prefix + "styles/syn.json")),
    ]
    urls = [url for tilejson in tilejsons for url in tilejson["tiles"]]
    urls += [
        style["sprite"] + variant for variant in (".json", ".png", "@2x.json", "@2x.png")
    ]
    urls.append(style["glyphs"])

    def is_rendered(url):
        return url.endswith(".png") and "{z}" in url

    fetched = 0
    # Rendering takes the most memory, so it comes last.
    for url in sorted(urls, key=is_rendered):
        if is_rendered(url) and not raster:
            if not url.startswith(prefix):
                sys.exit(f"tile URL check: {url} is not under {prefix}")
            continue
        get(url)
        fetched += 1
    print(
        f"tile URL check: {fetched} of {len(urls)} generated URLs resolve under {prefix}"
    )


if __name__ == "__main__":
    if sys.argv[1] == "fixture":
        fixture(sys.argv[2])
    elif sys.argv[1] == "check":
        check(sys.argv[2], sys.argv[3:])
    else:
        sys.exit(__doc__)
