-- Sandbox only (#433): synthetic rows aimed at places where Rails and V2 are
-- likely to differ. Loaded after the shared fixtures, which it does not change.
-- Ids from 1000. Everything is a literal or a function of the row number, so
-- every load gives the same rows.
BEGIN;

-- Two public communities (one of them without rows) and a private one.
INSERT INTO communities(id, name, locale, country, created_at, updated_at, beta, public, slug, description) VALUES
  (1000, 'Muitas Vozes — Ñandú 100% 🌿', 'pt-BR', '', '2020-02-01 00:00:00', '2024-08-01 00:00:00', false, true, 'muitas_vozes',
   E'<p>"Aspas", ''simples'' &amp; <strong>negrito</strong>.</p>\n<p>Segunda linha<br>terceira.</p>'),
  (1001, '  sem nada: Ω 河 🌊', NULL, NULL, '2020-02-02 00:00:00', '2024-08-01 00:00:00', NULL, true, 'sem_nada', ''),
  (1002, 'RESTRICTED-MARKER private community', 'en', 'Brazil', '2020-02-03 00:00:00', '2024-08-02 00:00:00', false, false, 'so_membros', NULL);

INSERT INTO themes(id, active, created_at, updated_at, center_lat, center_long, zoom, pitch, bearing, mapbox_3d, map_projection, community_id) VALUES
  (1000, true, '2020-07-03 00:00:00', '2024-07-03 00:00:00', -3.123456, -60.654321, 6.500000, 0.000000, -179.999999, false, 0, 1000),
  (1001, false, '2020-07-04 00:00:00', '2024-07-04 00:00:00', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 1001),
  (1002, true, '2020-07-05 00:00:00', '2024-07-05 00:00:00', 0.000000, 0.000000, 2.000000, 0.000000, 0.000000, false, 0, 1002);

-- 1006 has no coordinates, 1008 has no story, 1009 has only restricted stories.
INSERT INTO places(id, name, type_of_place, created_at, updated_at, lat, long, region, description, community_id) VALUES
  (1000, 'Água Boa', 'river & stream', '2020-03-01 00:00:00', '2024-03-01 00:00:00', -3.123456, -60.654321, 'Alto Rio #1', '<p>Margem.</p>', 1000),
  (1001, 'água boa', 'Aldeia', '2020-03-01 00:00:00', '2024-03-01 00:00:00', 89.999999, 179.999999, 'alto rio #1', E'Line one\nLine two "quoted" & <b>bold</b>', 1000),
  (1002, '  Leading spaces, 2nd', 'aldeia', '2020-03-01 00:00:00', '2024-03-01 00:00:00', -90, -180, 'a+b', 'a < b && c > d', 1000),
  (1003, '🌊 Emoji Place', '', '2020-03-02 00:00:00', '2024-03-02 00:00:00', 0, 0, '', '', 1000),
  (1004, 'Река', NULL, '2020-03-02 00:00:00', '2024-03-02 00:00:00', 1.5, 2.000001, NULL, NULL, 1000),
  (1005, '河流 123', 'aldeia/village?', '2020-03-02 00:00:00', '2024-03-02 00:00:00', 45.000001, -0.000001, 'Región Ñ', '<p>' || repeat('Longa história do rio. ', 400) || '</p><script>alert(1)</script>', 1000),
  (1006, 'No coordinates', 'no-coordinates', '2020-03-03 00:00:00', '2024-03-03 00:00:00', NULL, NULL, 'Sem mapa', NULL, 1000),  (1008, 'Unused place', 'unused', '2020-03-03 00:00:00', '2024-03-03 00:00:00', 5, 5, 'Unused', NULL, 1000),
  (1009, 'RESTRICTED-MARKER place', 'RESTRICTED-MARKER', '2020-03-04 00:00:00', '2024-03-04 00:00:00', 6, 6, 'RESTRICTED-MARKER', NULL, 1000),
  (1010, 'RESTRICTED-MARKER private place', NULL, '2020-03-04 00:00:00', '2024-03-04 00:00:00', 7, 7, NULL, NULL, 1002);

INSERT INTO speakers(id, name, created_at, updated_at, birthdate, birthplace_id, speaker_community, community_id) VALUES
  (1000, 'Ana Lima', '2020-04-01 00:00:00', '2024-04-01 00:00:00', '1950-12-31 00:00:00', 1000, 'Gente & Água', 1000),
  (1001, 'ana lima', '2020-04-01 00:00:00', '2024-04-01 00:00:00', '2000-02-29 23:30:00', 1004, 'gente & água', 1000),
  (1002, 'Álvaro Núñez "Zé" <3', '2020-04-01 00:00:00', '2024-04-01 00:00:00', '1899-01-01 00:00:00', NULL, 'a+b=c', 1000),
  (1003, '  Leading Speaker', '2020-04-02 00:00:00', '2024-04-02 00:00:00', NULL, NULL, NULL, 1000),
  (1004, 'Ω 김 123!', '2020-04-02 00:00:00', '2024-04-02 00:00:00', NULL, NULL, '', 1000),
  (1005, '🎙️ Voz', '2020-04-02 00:00:00', '2024-04-02 00:00:00', NULL, 1006, 'Região 100% #1', 1000),
  (1006, 'RESTRICTED-MARKER speaker', '2020-04-03 00:00:00', '2024-04-03 00:00:00', NULL, NULL, 'RESTRICTED-MARKER', 1000),
  (1007, 'RESTRICTED-MARKER private speaker', '2020-04-03 00:00:00', '2024-04-03 00:00:00', NULL, NULL, NULL, 1002);

-- 120 public stories: three pages of the comparison's 50. 13 titles repeat, and
-- 7 stories share each created_at and 9 each updated_at, so ties cross pages.
INSERT INTO stories(id, title, "desc", created_at, updated_at, permission_level, date_interviewed, language, interview_location_id, interviewer_id, community_id, topic)
SELECT 1000 + n,
  (ARRAY['Zebra', 'zebra', 'Álvaro e o rio', 'alvaro e o rio', '10 rios', '9 rios', '!Aviso: cheia?', '  Leading spaces', '🌿 Folha', 'Река', '河流的故事', 'O "rio" & a <mata>', 'Ábaco'])[1 + n % 13],
  (ARRAY[NULL, '', '<p>Plain story.</p>', E'Line one\nLine two\n\nLine four', 'She said "no" & left; 1 < 2 > 0', '<p>Um <em>rio</em> <a href="https://example.org/?a=1&b=2">link</a></p><ul><li>item</li></ul>', repeat('Texto longo sobre o rio. ', 300), '  spaced  ', '<h1>Title</h1><img src="x" onerror="alert(1)"><div style="color:red">styled</div>'])[1 + n % 9],
  timestamp '2021-01-01' + (n / 7) * interval '1 day',
  timestamp '2022-01-01' + (n / 9) * interval '1 day',
  0,
  CASE WHEN n % 4 = 0 THEN NULL ELSE timestamp '2019-05-05 23:30:00' END,
  (ARRAY['Português', 'português', 'Tupi-Guarani (Nheengatu)', 'a&b=c', 'Монгол', '', NULL])[1 + n % 7],
  CASE WHEN n % 3 = 0 THEN 1000 + n % 6 END,
  CASE WHEN n % 5 = 0 THEN 1000 + n % 6 END,
  1000,
  (ARRAY['fish & water', 'a+b=c', '100% #1', 'comma, value', 'semi;colon', 'slash/and?question', 'Água e Terra', 'Water', 'water ', 'water', '', NULL, '  '])[1 + n % 13]
FROM generate_series(0, 119) AS n;

-- Not valid to create in Rails (it wants a speaker and a place with
-- coordinates), but reachable: delete the last one, or clear its coordinates.
INSERT INTO stories(id, title, created_at, updated_at, permission_level, language, community_id, topic) VALUES
  (1200, 'Without a place', '2021-03-01 00:00:00', '2022-03-01 00:00:00', 0, 'only-without-place', 1000, 'only-without-place'),
  (1201, 'Without a speaker', '2021-03-02 00:00:00', '2022-03-02 00:00:00', 0, 'only-without-speaker', 1000, 'only-without-speaker'),
  (1202, 'Only a place without coordinates', '2021-03-03 00:00:00', '2022-03-03 00:00:00', 0, 'only-without-coordinates', 1000, 'only-without-coordinates');

-- Never public: member-only, editor-only, and a story of the private community.
INSERT INTO stories(id, title, "desc", created_at, updated_at, permission_level, language, interview_location_id, interviewer_id, community_id, topic) VALUES
  (1203, 'RESTRICTED-MARKER member story', 'RESTRICTED-MARKER', '2023-01-01 00:00:00', '2023-01-01 00:00:00', 1, 'RESTRICTED-MARKER', 1009, 1006, 1000, 'RESTRICTED-MARKER'),
  (1204, 'RESTRICTED-MARKER editor story', 'RESTRICTED-MARKER', '2023-01-02 00:00:00', '2023-01-02 00:00:00', 2, 'RESTRICTED-MARKER', 1009, 1006, 1000, 'RESTRICTED-MARKER'),
  (1205, 'RESTRICTED-MARKER private community story', 'RESTRICTED-MARKER', '2023-01-03 00:00:00', '2023-01-03 00:00:00', 0, 'RESTRICTED-MARKER', NULL, NULL, 1002, 'RESTRICTED-MARKER');

-- A member story of rio_verde that both sides show alike, for
-- "sandbox.sh prove-signed-in". Its title has no word of three letters, so the
-- signed-in comparison takes no search word from it.
INSERT INTO stories(id, title, "desc", created_at, updated_at, permission_level, community_id) VALUES
  (1206, 'Eu & tu', 'Só nós.', '2023-01-04 00:00:00', '2023-01-04 00:00:00', 1, 10);

-- Places are shared by many stories. Some stories have a second place or
-- speaker, listed with the higher id first.
INSERT INTO places_stories(id, story_id, place_id)
SELECT 1000 + n, 1000 + n, 1000 + n % 6 FROM generate_series(0, 119) AS n;
INSERT INTO places_stories(id, story_id, place_id)
SELECT 1200 + n, 1000 + n, (ARRAY[1006, 1000])[1 + n / 10 % 2]
FROM generate_series(1, 111, 10) AS n;
INSERT INTO places_stories(id, story_id, place_id) VALUES
  (1400, 1201, 1000), (1401, 1202, 1006), (1402, 1203, 1009), (1403, 1204, 1009),
  (1404, 1205, 1010), (1405, 1203, 1000), (1406, 1206, 50);

INSERT INTO speaker_stories(id, speaker_id, story_id)
SELECT 1000 + n, 1000 + n % 6, 1000 + n FROM generate_series(0, 119) AS n;
INSERT INTO speaker_stories(id, speaker_id, story_id)
SELECT 1200 + n, 1000 + (n + 3) % 6, 1000 + n FROM generate_series(0, 110, 11) AS n;
INSERT INTO speaker_stories(id, speaker_id, story_id) VALUES
  (1400, 1000, 1200), (1401, 1000, 1202), (1402, 1006, 1203), (1403, 1006, 1204),
  (1404, 1007, 1205), (1405, 1000, 1203), (1406, 40, 1206);

-- Story 1002 has four media whose ids, times and blob ids are in three
-- different orders. The attachments reuse image blobs of the fixtures.
INSERT INTO media(id, story_id, created_at, updated_at) VALUES
  (1000, 1000, '2021-06-01 00:00:00', '2021-06-01 00:00:00'),
  (1001, 1001, '2021-06-01 00:00:00', '2021-06-01 00:00:00'),
  (1002, 1002, '2021-06-04 00:00:00', '2021-06-04 00:00:00'),
  (1003, 1002, '2021-06-03 00:00:00', '2021-06-03 00:00:00'),
  (1004, 1002, '2021-06-02 00:00:00', '2021-06-02 00:00:00'),
  (1005, 1002, '2021-06-01 00:00:00', '2021-06-01 00:00:00'),
  (1006, 1203, '2021-06-01 00:00:00', '2021-06-01 00:00:00');

INSERT INTO active_storage_attachments(id, name, record_type, record_id, blob_id, created_at) VALUES
  (1000, 'media', 'Media', 1000, 100, '2021-06-01 00:00:00'),
  (1001, 'media', 'Media', 1001, 101, '2021-06-01 00:00:00'),
  (1002, 'media', 'Media', 1002, 103, '2021-06-04 00:00:00'),
  (1003, 'media', 'Media', 1003, 100, '2021-06-03 00:00:00'),
  (1004, 'media', 'Media', 1004, 111, '2021-06-02 00:00:00'),
  (1005, 'media', 'Media', 1005, 101, '2021-06-01 00:00:00'),
  (1006, 'media', 'Media', 1006, 103, '2021-06-01 00:00:00'),
  (1007, 'photo', 'Speaker', 1000, 103, '2021-06-01 00:00:00'),
  (1008, 'photo', 'Place', 1000, 101, '2021-06-01 00:00:00');

COMMIT;

-- So that V1 plans, and so orders tied rows, alike in every run.
ANALYZE;
