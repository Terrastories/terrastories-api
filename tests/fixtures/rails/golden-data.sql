-- Hand-written. Loaded by tests/migration/explore-golden.integration.test.ts and
-- by scripts/shadow/sandbox, on top of data.sql and edge-data.sql: rows that make Explore ordering, filters
-- and omitted keys observable. A second public community, and two more public
-- stories in community 10.
BEGIN;

INSERT INTO communities(id, name, locale, country, created_at, updated_at, beta, public, slug, description) VALUES
  (13, 'Lago Azul', 'en', 'Brazil', '2020-01-04 00:00:00', '2024-06-01 00:00:00', false, true, 'lago_azul', '<p>Second public community.</p>');

INSERT INTO themes(
  id, active, created_at, updated_at, center_lat, center_long, zoom, pitch,
  bearing, mapbox_3d, map_projection, community_id
) VALUES
  (61, true, '2020-07-02 00:00:00', '2024-07-02 00:00:00', 10.000000, 20.000000, 2.000000, 0.000000, 0.000000, false, 0, 13);

INSERT INTO places(id, name, type_of_place, created_at, updated_at, lat, long, region, description, community_id) VALUES
  (54, 'Cachoeira Baixa', 'waterfall', '2020-02-05 00:00:00', '2024-02-05 00:00:00', -3.500000, -50.250000, 'Baixo Rio', NULL, 10);

INSERT INTO speakers(id, name, created_at, updated_at, birthdate, birthplace_id, speaker_community, community_id) VALUES
  (43, 'Ana Lima', '2020-03-04 00:00:00', '2024-03-04 00:00:00', NULL, NULL, 'Gente do Norte', 10);

INSERT INTO stories(
  id, title, "desc", created_at, updated_at, permission_level, date_interviewed,
  language, interview_location_id, interviewer_id, community_id, topic
) VALUES
  (35, 'Zulu Story', '<p>Second public story</p>', '2020-05-10 00:00:00', '2024-04-01 00:00:00', 0, NULL, 'Tupi', NULL, NULL, 10, 'water'),
  (36, 'Alpha Story', '<p>Third public story</p>', '2020-05-20 00:00:00', '2024-05-02 00:00:00', 0, NULL, 'Portuguese', NULL, NULL, 10, NULL);

INSERT INTO places_stories(id, story_id, place_id) VALUES
  (10, 35, 54),
  (11, 36, 50),
  (12, 36, 54);

INSERT INTO speaker_stories(id, speaker_id, story_id) VALUES
  (10, 43, 35),
  (11, 40, 36);

COMMIT;
