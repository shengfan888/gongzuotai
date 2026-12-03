-- Historical revisions remain shared. Audience is content, so changing it requires a new revision.
ALTER TABLE cms_revisions ADD COLUMN audience text NOT NULL DEFAULT 'all'
 CHECK(audience IN ('all','customer','supplier'));

CREATE FUNCTION cms_revision_audience_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.audience<>'all' AND NOT EXISTS (
   SELECT 1 FROM cms_entries e WHERE e.id=NEW.entry_id
    AND e.content_type IN ('home_notice','service_claim','service_scope','help')
 ) THEN RAISE EXCEPTION 'Global CMS configuration must use all audiences'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER cms_revision_audience_allowed BEFORE INSERT ON cms_revisions
 FOR EACH ROW EXECUTE FUNCTION cms_revision_audience_guard();

CREATE OR REPLACE FUNCTION cms_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'CMS revisions are immutable; withdraw publication instead'; END IF;
 IF ROW(NEW.entry_id,NEW.version_no,NEW.title,NEW.claim_text,NEW.evidence_ref,NEW.reviewer,NEW.review_due,NEW.requires_evidence,NEW.author_id,NEW.created_at,NEW.structured_data,NEW.audience)
    IS DISTINCT FROM ROW(OLD.entry_id,OLD.version_no,OLD.title,OLD.claim_text,OLD.evidence_ref,OLD.reviewer,OLD.review_due,OLD.requires_evidence,OLD.author_id,OLD.created_at,OLD.structured_data,OLD.audience)
 THEN RAISE EXCEPTION 'CMS content revisions are immutable; create a new revision'; END IF;
 IF NOT ((OLD.status='draft' AND NEW.status='submitted') OR (OLD.status='submitted' AND NEW.status IN ('approved','rejected')))
 THEN RAISE EXCEPTION 'Invalid CMS review transition'; END IF;
 IF NEW.status='submitted' AND (NEW.reviewer IS NULL OR NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL)
 THEN RAISE EXCEPTION 'CMS submission needs an independent reviewer'; END IF;
 IF NEW.status IN ('approved','rejected') AND NEW.reviewed_by IS DISTINCT FROM NEW.reviewer
 THEN RAISE EXCEPTION 'Only the assigned reviewer can decide CMS review'; END IF;
 RETURN NEW;
END $$;
