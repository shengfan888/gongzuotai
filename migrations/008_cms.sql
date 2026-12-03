CREATE TABLE cms_entries (
 id uuid PRIMARY KEY,
 slug text NOT NULL UNIQUE,
 content_type text NOT NULL CHECK(content_type IN ('service_claim','help','service_scope','home_notice')),
 latest_revision_id uuid,
 published_revision_id uuid,
 publication_state text NOT NULL DEFAULT 'unpublished' CHECK(publication_state IN ('unpublished','published','withdrawn')),
 published_at timestamptz,
 revision integer NOT NULL DEFAULT 1 CHECK(revision>0),
 is_demo boolean NOT NULL DEFAULT false,
 created_by uuid NOT NULL REFERENCES users(id),
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cms_revisions (
 id uuid PRIMARY KEY,
 entry_id uuid NOT NULL REFERENCES cms_entries(id),
 version_no integer NOT NULL CHECK(version_no>0),
 title text NOT NULL,
 claim_text text NOT NULL,
 evidence_ref uuid REFERENCES media_assets(id),
 reviewer uuid REFERENCES users(id),
 review_due timestamptz NOT NULL,
 requires_evidence boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','approved','rejected')),
 author_id uuid NOT NULL REFERENCES users(id),
 reviewed_by uuid REFERENCES users(id),
 review_note text,
 reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(entry_id,version_no),
 UNIQUE(entry_id,id),
 CHECK(reviewer IS NULL OR reviewer<>author_id),
 CHECK(reviewed_by IS NULL OR reviewed_by<>author_id),
 CHECK(status NOT IN ('approved','rejected') OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND review_note IS NOT NULL))
);

ALTER TABLE cms_entries ADD CONSTRAINT cms_latest_revision_same_entry FOREIGN KEY(id,latest_revision_id) REFERENCES cms_revisions(entry_id,id);
ALTER TABLE cms_entries ADD CONSTRAINT cms_published_revision_same_entry FOREIGN KEY(id,published_revision_id) REFERENCES cms_revisions(entry_id,id);

CREATE TABLE cms_publication_events (
 id uuid PRIMARY KEY,
 entry_id uuid NOT NULL REFERENCES cms_entries(id),
 revision_id uuid NOT NULL,
 previous_revision_id uuid,
 action text NOT NULL CHECK(action IN ('publish','rollback','withdraw')),
 actor_id uuid NOT NULL REFERENCES users(id),
 reason text,
 created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(entry_id,revision_id) REFERENCES cms_revisions(entry_id,id),
 FOREIGN KEY(entry_id,previous_revision_id) REFERENCES cms_revisions(entry_id,id)
);
CREATE INDEX cms_review_queue ON cms_revisions(status,reviewer,review_due);
CREATE INDEX cms_publication_history ON cms_publication_events(entry_id,created_at DESC);

CREATE FUNCTION cms_revision_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'CMS revisions are immutable; withdraw publication instead'; END IF;
 IF ROW(NEW.entry_id,NEW.version_no,NEW.title,NEW.claim_text,NEW.evidence_ref,NEW.reviewer,NEW.review_due,NEW.requires_evidence,NEW.author_id,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.entry_id,OLD.version_no,OLD.title,OLD.claim_text,OLD.evidence_ref,OLD.reviewer,OLD.review_due,OLD.requires_evidence,OLD.author_id,OLD.created_at)
 THEN RAISE EXCEPTION 'CMS content revisions are immutable; create a new revision'; END IF;
 IF NOT ((OLD.status='draft' AND NEW.status='submitted') OR (OLD.status='submitted' AND NEW.status IN ('approved','rejected')))
 THEN RAISE EXCEPTION 'Invalid CMS review transition'; END IF;
 IF NEW.status='submitted' AND (NEW.reviewer IS NULL OR NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL)
 THEN RAISE EXCEPTION 'CMS submission needs an independent reviewer'; END IF;
 IF NEW.status IN ('approved','rejected') AND NEW.reviewed_by IS DISTINCT FROM NEW.reviewer
 THEN RAISE EXCEPTION 'Only the assigned reviewer can decide CMS review'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER cms_revision_immutable BEFORE UPDATE OR DELETE ON cms_revisions FOR EACH ROW EXECUTE FUNCTION cms_revision_guard();

CREATE FUNCTION cms_event_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'CMS publication events are immutable'; END $$;
CREATE TRIGGER cms_events_immutable BEFORE UPDATE OR DELETE ON cms_publication_events FOR EACH ROW EXECUTE FUNCTION cms_event_guard();
