ALTER TABLE media_assets ADD COLUMN original_storage_key text;
ALTER TABLE media_assets ADD COLUMN original_mime_type text;
ALTER TABLE media_assets ADD COLUMN original_byte_size bigint CHECK(original_byte_size>0);
ALTER TABLE media_assets ADD COLUMN thumbnail_storage_key text;
