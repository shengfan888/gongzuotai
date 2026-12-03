ALTER TABLE media_assets ADD COLUMN malware_scan_status text NOT NULL DEFAULT 'not_configured'
 CHECK(malware_scan_status IN ('not_configured','pending','running','clean','infected','failed','disabled'));
ALTER TABLE media_assets ADD COLUMN malware_scan_engine text;
ALTER TABLE media_assets ADD COLUMN malware_scanned_at timestamptz;
ALTER TABLE media_assets ADD COLUMN malware_scan_error text;
ALTER TABLE media_assets ADD COLUMN format_scan_status text CHECK(format_scan_status IN ('ready','quarantined','rejected'));
CREATE TABLE asset_scan_jobs (
 id uuid PRIMARY KEY,asset_id uuid NOT NULL UNIQUE REFERENCES media_assets(id),source_hash text NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','running','clean','infected','failed','disabled')),
 engine text NOT NULL,attempts int NOT NULL DEFAULT 0,consecutive_failures int NOT NULL DEFAULT 0,
 next_attempt_at timestamptz NOT NULL DEFAULT now(),started_at timestamptz,finished_at timestamptz,
 scanned_files jsonb NOT NULL DEFAULT '[]',last_error text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX asset_scan_queue ON asset_scan_jobs(status,next_attempt_at);
CREATE INDEX asset_scan_backfill ON media_assets(malware_scan_status,created_at) WHERE status='active' AND upload_completed=true;
-- Infection is terminal for this immutable asset. A replacement must be a new upload.
CREATE FUNCTION protect_infected_asset() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.malware_scan_status='infected' AND
 (NEW.malware_scan_status<>'infected' OR NEW.status<>'revoked' OR NEW.scan_status<>'rejected')
 THEN RAISE EXCEPTION 'INFECTED_ASSET_IMMUTABLE' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER infected_asset_guard BEFORE UPDATE ON media_assets FOR EACH ROW EXECUTE FUNCTION protect_infected_asset();
