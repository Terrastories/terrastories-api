/**
 * The tables read around each write action (#433), under V2's names, so that a
 * change of any table that the end comparison covers is seen right after the
 * action, also when a later write restores it.
 */
import { COMPARED_TABLES } from '../writes.js';

/**
 * V1's tables under the names of V2, one for each compared table that V1 has.
 * Active Storage holds what V2 calls files and attachments: a blob is a file
 * (its key under V2's storage_key, its checksum under the same name), and an
 * attachment is a row of active_storage_attachments, with a media row as the
 * story attachment of V1. V1's themes are V2's community_map_configs (with
 * other column names), and V1's media_links are V2's external_media_links.
 * V2's themes and community_media have no V1 table: they are read on V2 only
 * (V2_ONLY_TABLES).
 */
export const V1_TABLES: Record<string, string> = {
  communities: 'SELECT * FROM communities',
  community_map_configs: 'SELECT * FROM themes',
  external_media_links: 'SELECT * FROM media_links',
  stories: 'SELECT * FROM stories',
  places: 'SELECT * FROM places',
  speakers: 'SELECT * FROM speakers',
  users: 'SELECT *, encrypted_password AS password_hash FROM users',
  files:
    'SELECT id, checksum, key AS storage_key, filename, content_type, byte_size FROM active_storage_blobs',
  story_places: 'SELECT * FROM places_stories',
  story_speakers: 'SELECT * FROM speaker_stories',
  attachments: `
    SELECT a.id, a.blob_id AS file_id, b.checksum,
      CASE WHEN m.id IS NULL THEN lower(a.record_type) ELSE 'story' END AS owner_type,
      COALESCE(m.story_id, a.record_id) AS owner_id,
      CASE WHEN m.id IS NULL THEN lower(a.record_type) || '_' || a.name
        ELSE 'story_media' END AS role
    FROM active_storage_attachments a
    JOIN active_storage_blobs b ON b.id = a.blob_id
    LEFT JOIN media m ON a.record_type = 'Media' AND m.id = a.record_id`,
};

/** The compared tables that have no V1 table: read on V2 only. */
export const V2_ONLY_TABLES = COMPARED_TABLES.filter(
  (table) => !(table in V1_TABLES)
);
