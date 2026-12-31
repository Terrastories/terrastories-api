# Replay recorded requests (operator guide)

`npm run shadow:replay` takes the file made by the [recorder](RECORD-REQUESTS.md), sends each distinct request once to the private V1 (`/api/...`) and once to V2 (`/explore/...`), and compares the two answers with the rules of [`shadow:compare`](../../docs/CONTRACTS.md#comparing-a-running-v1-with-v2) ([issue #434](https://github.com/Terrastories/terrastories-api/issues/434)).

Run it on the trusted machine that holds the recording and both servers. Both servers must hold the same copy of V1.

```sh
npm run --silent shadow:replay -- --requests ~/shadow-requests.jsonl \
  --v1 http://private-v1:3000 --v2 http://shadow:3000 \
  --captured-at 2026-12-01T00:00:00Z --out ~/replay-records.jsonl
```

`--captured-at` is when the copy was taken. `--out` must not exist yet. `--mapbox-exposed SLUG`, `--mapbox-hidden SLUG` and `--v1-default-style URL` mean the same as in `shadow:compare`. `--delay-ms` (default 250) is the pause before each request, and `--timeout-ms` (default 15000) the limit for one answer. Keep `--silent`: without it, npm prints your command, which can name a community.

## What it sends

- Only `GET`, without cookies or credentials, one request at a time to each server. Redirects are not followed, and a JSON answer over 32 MiB is a failure.
- Only paths that pass the recorder's own rules, checked again before anything is sent.
- Never to the live V1 host names. The tool cannot recognise another DNS name for them, so check the address first.
- It stops after 10 requests in a row that failed on either server, and counts the rest as not sent. It does not retry.

## What it prints and writes

The recording holds what visitors typed. The summary and the `--out` file never hold a path, community name, search word or value: they name a request by its line in the recording and its route. They hold counts, statuses, field names, types and lengths, and may be shown to an agent. The recording may not.

`--out` receives the record format of `shadow:compare`, with `request` as `{route, line}`, `recorded`, the number of times the request was recorded, and `undecided` where [one request cannot decide](#what-it-cannot-prove). The same difference in the same field has the same fingerprint in both tools, with two exceptions:

- A request with several filters, a filter and a sort order, or the order `sort=updated_at asc`, has a label that the crawl never uses.
- In a story list with several pages, a lost, extra or reordered story can have other fingerprints here than in the crawl. The crawl compares the stories of all pages joined, the replay compares one page. Match these by hand.

In the summary, "requests" are recorded requests: a path recorded 40 times counts 40 times.

- `damaged lines` and `refused paths`: not sent. A damaged line is not what the recorder writes.
- `equal`, `allowed`, `changed`, `unexplained`, `failed`: each replayed request is in exactly one, by its worst difference. A failed request in which V2 also shows a fault, such as a leaked token, is `unexplained`; its failure is still listed.
- `recorded requests free of unexplained differences`: `equal`, `allowed` and `changed` as a share of every line in the recording, rounded down. Damaged, refused, unsent and failed requests are not free.
- `both servers answered 200`: the other equal answers are equal errors, which prove less.
- `private V1 status differs from live V1`: the private copy, not V2, differs from the live site at the time of the request, for example because a story is newer than the copy. It does not fail the run. A recorded 304 counts as 200, because the browser already held the answer.
- One line per fingerprint, with the recorded and distinct requests it affects.

The exit code is 0 when every line was replayed, none is `unexplained` or `failed`, and at least one pair answered 200. It is 1 otherwise, and 2 if the run did not happen or did not finish.

## What it cannot prove

Some rules of `shadow:compare` need several requests. The replay does not guess: such a difference stays `unexplained`, and its line and record say what is not known, with the number of requests it applies to. A difference that no further request could excuse is not marked. Use the crawl to decide.

- `undecided=option-may-have-no-story-in-v1`: V2 does not offer a filter option. That is allowed only when V1's list for it is empty.
- `undecided=row-may-be-on-another-page`: the two pages hold different stories. Stories that V1 dates alike, or the title order, can move a story to another page. A page is marked only when the list has another page, V2's page is in its documented order and no story is repeated. Under a date sort, both pages must also show the same dates in the same places, and each story that differs must have the date of the first story when there is an earlier page, or of the last story when there is a next page.
- `undecided=story-may-be-newer-than-copy` and `undecided=place-may-have-no-public-story`: V1 answers 200 and V2 answers 404.
- `undecided=place-may-have-no-coordinates`: V1 has a point at 0,0 and V2 has none. That is allowed only when V1's community answer shows that the place has no coordinates.

A request with one topic whose other spellings differ only in capitals or spaces also stays `unexplained`, unmarked: V2 joins them, and only the crawl asks V1 for all of them ([Topic filter](../../docs/EXPLORE-ADAPTER.md#topic-filter)).

It does not request media files, only compares their URLs, and it cannot replay signed-in pages or writes. It covers only what was recorded: see [what the counters cannot show](RECORD-REQUESTS.md#what-the-counters-cannot-show).

When you have finished, delete the recording as its [guide](RECORD-REQUESTS.md#where-the-file-is-and-how-to-delete-it) says.
