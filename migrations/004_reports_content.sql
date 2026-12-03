CREATE TABLE IF NOT EXISTS report_templates (
 id text PRIMARY KEY,title text NOT NULL,tier text NOT NULL CHECK(tier IN ('free','paid')),report_types text[] NOT NULL,
 price_minor bigint NOT NULL DEFAULT 0 CHECK(price_minor>=0),formats text[] NOT NULL DEFAULT '{html,pdf}',
 version int NOT NULL DEFAULT 1,layout text NOT NULL,status text NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS report_purchases (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),buyer_user_id uuid NOT NULL REFERENCES users(id),
 buyer_org_id uuid REFERENCES organizations(id),template_id text NOT NULL REFERENCES report_templates(id),
 total_minor bigint NOT NULL CHECK(total_minor>=0),currency text NOT NULL DEFAULT 'CNY',status text NOT NULL DEFAULT 'pending',revision int NOT NULL DEFAULT 1,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS report_entitlements (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),owner_user_id uuid NOT NULL REFERENCES users(id),
 owner_org_id uuid REFERENCES organizations(id),template_id text NOT NULL REFERENCES report_templates(id),
 status text NOT NULL DEFAULT 'active',purchase_id uuid NOT NULL UNIQUE REFERENCES report_purchases(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS reports (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),created_by uuid NOT NULL REFERENCES users(id),audience text NOT NULL,
 title text NOT NULL,report_type text NOT NULL,tier text NOT NULL,template_id text NOT NULL REFERENCES report_templates(id),template_version int NOT NULL,
 source_plan_revision_id uuid REFERENCES plan_revisions(id),source_quote_revision_id uuid,source_snapshot_at timestamptz NOT NULL,
 source_bundle jsonb NOT NULL,sections jsonb NOT NULL DEFAULT '[]',missing_facts jsonb NOT NULL DEFAULT '[]',
 status text NOT NULL DEFAULT 'draft',job_state text NOT NULL DEFAULT 'queued',job_attempts int NOT NULL DEFAULT 0,last_error text,
 revision int NOT NULL DEFAULT 1,approved_by uuid REFERENCES users(id),approved_at timestamptz,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS report_exports (
 id uuid PRIMARY KEY,report_id uuid NOT NULL REFERENCES reports(id),requested_by uuid NOT NULL REFERENCES users(id),
 format text NOT NULL CHECK(format IN ('html','pdf')),status text NOT NULL DEFAULT 'queued',storage_key text,error text,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS expert_orders (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),created_by uuid NOT NULL REFERENCES users(id),expert_id uuid REFERENCES users(id),
 title text NOT NULL,brief text NOT NULL,deliverables text NOT NULL DEFAULT '',due_at timestamptz,revision_limit int NOT NULL DEFAULT 2,
 revisions_used int NOT NULL DEFAULT 0,quoted_minor bigint CHECK(quoted_minor>=0),payment_conditions_met boolean NOT NULL DEFAULT false,
 status text NOT NULL DEFAULT 'brief_pending',delivery_asset_id uuid REFERENCES media_assets(id),review_note text,
 revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS publications (
 id uuid PRIMARY KEY,project_id uuid REFERENCES projects(id),report_id uuid REFERENCES reports(id),created_by uuid NOT NULL REFERENCES users(id),
 title text NOT NULL,summary text NOT NULL,body jsonb NOT NULL DEFAULT '[]',business_line text NOT NULL,
 status text NOT NULL DEFAULT 'draft',token_hash text NOT NULL UNIQUE,asset_ids uuid[] NOT NULL DEFAULT '{}',
 copyable_items jsonb NOT NULL DEFAULT '[]',authorization_note text NOT NULL,revision int NOT NULL DEFAULT 1,is_demo boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),published_at timestamptz
);
CREATE TABLE IF NOT EXISTS content_reactions (
 publication_id uuid NOT NULL REFERENCES publications(id),user_id uuid NOT NULL REFERENCES users(id),kind text NOT NULL CHECK(kind IN ('favorite','like')),
 active boolean NOT NULL DEFAULT true,PRIMARY KEY(publication_id,user_id,kind)
);
CREATE TABLE IF NOT EXISTS discussion_threads (
 id uuid PRIMARY KEY,scope text NOT NULL CHECK(scope IN ('public','project')),project_id uuid REFERENCES projects(id),publication_id uuid REFERENCES publications(id),
 author_id uuid NOT NULL REFERENCES users(id),title text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),
 CHECK((scope='project' AND project_id IS NOT NULL AND publication_id IS NULL) OR (scope='public' AND publication_id IS NOT NULL AND project_id IS NULL))
);
CREATE TABLE IF NOT EXISTS discussion_messages (
 id uuid PRIMARY KEY,thread_id uuid NOT NULL REFERENCES discussion_threads(id),author_id uuid NOT NULL REFERENCES users(id),
 body text NOT NULL,moderation_state text NOT NULL DEFAULT 'pending',moderation_reason text,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS polls (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),created_by uuid NOT NULL REFERENCES users(id),
 title text NOT NULL,options jsonb NOT NULL,closes_at timestamptz NOT NULL,result_visibility text NOT NULL DEFAULT 'participants',created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS poll_votes (
 poll_id uuid NOT NULL REFERENCES polls(id),participation_id uuid NOT NULL REFERENCES participations(id),
 option_index int NOT NULL CHECK(option_index>=0),updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(poll_id,participation_id)
);
CREATE TABLE IF NOT EXISTS service_cases (
 id uuid PRIMARY KEY,project_id uuid NOT NULL REFERENCES projects(id),type text NOT NULL,title text NOT NULL,scope text NOT NULL,owner_id uuid NOT NULL REFERENCES users(id),
 provider text NOT NULL DEFAULT '',details jsonb NOT NULL DEFAULT '{}',status text NOT NULL DEFAULT 'open',result_status text NOT NULL DEFAULT 'unconfirmed',evidence_id uuid REFERENCES media_assets(id),
 due_at timestamptz,revision int NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS service_case_events (
 id uuid PRIMARY KEY,case_id uuid NOT NULL REFERENCES service_cases(id),actor_id uuid NOT NULL REFERENCES users(id),status text NOT NULL,
 note text NOT NULL,evidence_id uuid REFERENCES media_assets(id),created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS account_recovery_requests (
 id uuid PRIMARY KEY,created_by uuid NOT NULL REFERENCES users(id),reason text NOT NULL,status text NOT NULL DEFAULT 'open',created_at timestamptz NOT NULL DEFAULT now()
);
