#!/usr/bin/env python3
"""Synthetic offline map and URL check for field-kit-compose-check.sh.

fixture <dir> <tileserver config>  writes <dir>/tiles and <dir>/config.json, the
    shipped config plus one synthetic data source and style. No real map data.
check <origin> [curl options...]   follows every URL tileserver generates for
    that data through nginx: each must stay under <origin>/tiles/ and answer 200.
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


def fixture(out, shipped):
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

    with open(shipped, encoding="utf-8") as file:
        config = json.load(file)
    config["data"] = {"synthetic": {"mbtiles": "synthetic.mbtiles"}}
    config["styles"] = {"syn": {"style": "syn/style.json"}}
    write(os.path.join(out, "config.json"), json.dumps(config).encode())

    # The container user is not the user who runs this.
    subprocess.run(["chmod", "-R", "a+rX", out], check=True)


def check(origin, curl_options):
    prefix = origin + "/tiles/"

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
            ["curl", "-gsS", "--max-time", "60", *curl_options, "-w", "\n%{http_code}", url],
            capture_output=True,
        )
        body, _, status = result.stdout.rpartition(b"\n")
        if result.returncode != 0 or status != b"200":
            sys.exit(
                f"tile URL check: {url} answered {status.decode()} {result.stderr.decode()}"
            )
        return body

    listed = json.loads(get(prefix + "styles.json"))
    style = json.loads(get(listed[0]["url"]))
    tilejsons = [
        json.loads(get(style["sources"]["s"]["url"])),
        json.loads(get(prefix + "data/synthetic.json")),
        json.loads(get(prefix + "styles/syn.json")),
    ]
    urls = [url for tilejson in tilejsons for url in tilejson["tiles"]]
    urls += [style["sprite"] + ".json", style["sprite"] + "@2x.png", style["glyphs"]]
    for url in urls:
        get(url)
    print(f"tile URL check: {len(urls)} generated URLs resolve under {prefix}")


if __name__ == "__main__":
    if sys.argv[1] == "fixture":
        fixture(sys.argv[2], sys.argv[3])
    elif sys.argv[1] == "check":
        check(sys.argv[2], sys.argv[3:])
    else:
        sys.exit(__doc__)
