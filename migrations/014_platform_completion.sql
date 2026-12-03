ALTER TABLE project_members ADD COLUMN expires_at timestamptz;
ALTER TABLE project_members ADD COLUMN revision int NOT NULL DEFAULT 1;
CREATE TABLE project_invitations (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),target_user_id uuid NOT NULL REFERENCES users(id),
 invited_by uuid NOT NULL REFERENCES users(id),role text NOT NULL,party_org_id uuid REFERENCES organizations(id),
 expires_at timestamptz NOT NULL,member_expires_at timestamptz,status text NOT NULL DEFAULT 'pending',
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE media_assets ADD COLUMN upload_completed boolean NOT NULL DEFAULT true;
CREATE TABLE upload_intents (
 id uuid PRIMARY KEY,owner_id uuid NOT NULL REFERENCES users(id),project_id uuid REFERENCES projects(id),
 idempotency_key text NOT NULL,request_hash text NOT NULL,fields jsonb NOT NULL,
 filename text NOT NULL,expected_size bigint NOT NULL CHECK(expected_size>0 AND expected_size<=20971520),
 expected_hash text NOT NULL,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','uploaded','completed','expired','cancelled')),
 asset_id uuid REFERENCES media_assets(id),expires_at timestamptz NOT NULL,completed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(owner_id,idempotency_key)
);
CREATE INDEX upload_expiry ON upload_intents(expires_at) WHERE status IN ('pending','uploaded');
CREATE TABLE operational_events (
 id uuid PRIMARY KEY,request_id text NOT NULL,category text NOT NULL,code text NOT NULL,
 http_status int NOT NULL,actor_id uuid REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX operational_events_recent ON operational_events(created_at,category);
ALTER TABLE projects ADD COLUMN visibility text NOT NULL DEFAULT 'team' CHECK(visibility IN ('team','restricted'));
UPDATE projects SET visibility='restricted' WHERE business_line='vip_reception';
CREATE TABLE service_case_revisions (
 case_id uuid NOT NULL REFERENCES service_cases(id),revision int NOT NULL,snapshot jsonb NOT NULL,
 changed_by uuid REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(case_id,revision)
);
ALTER TABLE service_cases ADD COLUMN authorized_user_ids uuid[] NOT NULL DEFAULT '{}';
UPDATE service_cases SET authorized_user_ids=ARRAY[owner_id];
INSERT INTO service_case_revisions(case_id,revision,snapshot) SELECT id,revision,to_jsonb(service_cases) FROM service_cases;
CREATE OR REPLACE FUNCTION record_service_case_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN INSERT INTO service_case_revisions(case_id,revision,snapshot) VALUES(NEW.id,NEW.revision,to_jsonb(NEW)) ON CONFLICT DO NOTHING; RETURN NEW; END $$;
CREATE TRIGGER service_case_history AFTER INSERT OR UPDATE ON service_cases FOR EACH ROW EXECUTE FUNCTION record_service_case_revision();
CREATE TABLE service_checkpoints (
 id uuid PRIMARY KEY,case_id uuid NOT NULL REFERENCES service_cases(id),step_key text NOT NULL,title text NOT NULL,
 required boolean NOT NULL DEFAULT true,evidence_required boolean NOT NULL DEFAULT false,sequence_no int NOT NULL,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','delivered','accepted','waived')),
 evidence_id uuid REFERENCES media_assets(id),details jsonb NOT NULL DEFAULT '{}',delivered_by uuid REFERENCES users(id),accepted_by uuid REFERENCES users(id),
 revision int NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now(),UNIQUE(case_id,step_key)
);
ALTER TABLE plan_revisions ADD CONSTRAINT plan_project_pair UNIQUE(project_id,id);
ALTER TABLE projects ADD COLUMN selected_quote_plan_revision_id uuid;
ALTER TABLE projects ADD CONSTRAINT execution_plan_same_project FOREIGN KEY(id,active_plan_revision_id) REFERENCES plan_revisions(project_id,id);
ALTER TABLE projects ADD CONSTRAINT quote_plan_same_project FOREIGN KEY(id,selected_quote_plan_revision_id) REFERENCES plan_revisions(project_id,id);
ALTER TABLE reports ADD CONSTRAINT report_plan_same_project FOREIGN KEY(project_id,source_plan_revision_id) REFERENCES plan_revisions(project_id,id);
ALTER TABLE reports ADD COLUMN template_snapshot jsonb;
ALTER TABLE reports ADD COLUMN parent_report_id uuid REFERENCES reports(id);
ALTER TABLE reports ADD COLUMN created_context jsonb;
UPDATE reports SET template_snapshot=to_jsonb(t) FROM report_templates t WHERE t.id=reports.template_id;
UPDATE reports SET created_context=jsonb_build_object('role',u.role,'org_id',u.org_id) FROM users u WHERE u.id=reports.created_by;
ALTER TABLE report_exports ADD COLUMN requested_context jsonb;
UPDATE report_exports SET requested_context=jsonb_build_object('role',u.role,'org_id',u.org_id) FROM users u WHERE u.id=report_exports.requested_by;
CREATE TABLE report_history (
 report_id uuid NOT NULL REFERENCES reports(id),revision int NOT NULL,sections jsonb NOT NULL,status text NOT NULL,
 template_version int NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(report_id,revision)
);
INSERT INTO report_history(report_id,revision,sections,status,template_version) SELECT id,revision,sections,status,template_version FROM reports;
CREATE OR REPLACE FUNCTION preserve_report_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' AND OLD.status='approved' AND ROW(NEW.sections,NEW.source_bundle,NEW.template_snapshot,NEW.status,NEW.template_id,NEW.template_version,NEW.audience) IS DISTINCT FROM ROW(OLD.sections,OLD.source_bundle,OLD.template_snapshot,OLD.status,OLD.template_id,OLD.template_version,OLD.audience) THEN RAISE EXCEPTION 'APPROVED_REPORT_IMMUTABLE' USING ERRCODE='23514'; END IF;
 INSERT INTO report_history(report_id,revision,sections,status,template_version) VALUES(NEW.id,NEW.revision,NEW.sections,NEW.status,NEW.template_version) ON CONFLICT DO NOTHING;RETURN NEW;
END $$;
CREATE TRIGGER report_revision_history AFTER INSERT OR UPDATE ON reports FOR EACH ROW EXECUTE FUNCTION preserve_report_revision();
CREATE TABLE report_template_editions (
 id uuid PRIMARY KEY,template_id text NOT NULL REFERENCES report_templates(id),version int NOT NULL,snapshot jsonb NOT NULL,
 status text NOT NULL DEFAULT 'draft',created_by uuid NOT NULL REFERENCES users(id),reviewed_by uuid REFERENCES users(id),review_note text,
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(template_id,version)
);
