-- Size and MD5 (base64) of the PNG that media.sh writes.
UPDATE active_storage_blobs
SET byte_size = 99, checksum = 'lckSdbNCxrYQ6rlsIf3mpg=='
WHERE content_type = 'image/png';
