ALTER TABLE cms_entries DROP CONSTRAINT cms_entries_content_type_check;
ALTER TABLE cms_entries ADD CONSTRAINT cms_entries_content_type_check CHECK(content_type IN ('service_claim','help','service_scope','home_notice','business_scenarios','resource_category','requirement_schema','plan_template','service_hours','complaint_info','duty_contacts'));
ALTER TABLE cms_revisions ADD COLUMN structured_data jsonb NOT NULL DEFAULT '{}';
CREATE OR REPLACE FUNCTION cms_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'CMS revisions are immutable; withdraw publication instead'; END IF;
 IF ROW(NEW.entry_id,NEW.version_no,NEW.title,NEW.claim_text,NEW.evidence_ref,NEW.reviewer,NEW.review_due,NEW.requires_evidence,NEW.author_id,NEW.created_at,NEW.structured_data)
    IS DISTINCT FROM ROW(OLD.entry_id,OLD.version_no,OLD.title,OLD.claim_text,OLD.evidence_ref,OLD.reviewer,OLD.review_due,OLD.requires_evidence,OLD.author_id,OLD.created_at,OLD.structured_data)
 THEN RAISE EXCEPTION 'CMS content revisions are immutable; create a new revision'; END IF;
 IF NOT ((OLD.status='draft' AND NEW.status='submitted') OR (OLD.status='submitted' AND NEW.status IN ('approved','rejected')))
 THEN RAISE EXCEPTION 'Invalid CMS review transition'; END IF;
 IF NEW.status='submitted' AND (NEW.reviewer IS NULL OR NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL)
 THEN RAISE EXCEPTION 'CMS submission needs an independent reviewer'; END IF;
 IF NEW.status IN ('approved','rejected') AND NEW.reviewed_by IS DISTINCT FROM NEW.reviewer
 THEN RAISE EXCEPTION 'Only the assigned reviewer can decide CMS review'; END IF;
 RETURN NEW;
END $$;
