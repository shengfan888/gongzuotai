CREATE TABLE IF NOT EXISTS saved_content (
 user_id uuid NOT NULL REFERENCES users(id),kind text NOT NULL CHECK(kind IN ('template','resource')),target_id text NOT NULL,
 active boolean NOT NULL DEFAULT true,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(user_id,kind,target_id)
);
CREATE TABLE IF NOT EXISTS account_profiles (
 user_id uuid PRIMARY KEY REFERENCES users(id),city text NOT NULL DEFAULT '',preferences text NOT NULL DEFAULT '',revision integer NOT NULL DEFAULT 1,updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE publications ADD COLUMN IF NOT EXISTS review_state text NOT NULL DEFAULT 'pending';
ALTER TABLE publications ADD COLUMN IF NOT EXISTS review_note text;
ALTER TABLE publications ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES users(id);
ALTER TABLE publications ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
ALTER TABLE publications ADD COLUMN IF NOT EXISTS public_details jsonb NOT NULL DEFAULT '{}';
ALTER TABLE discussion_threads ADD COLUMN IF NOT EXISTS plan_revision_id uuid REFERENCES plan_revisions(id);
ALTER TABLE discussion_threads ADD COLUMN IF NOT EXISTS item_id text;
CREATE TABLE IF NOT EXISTS content_reports (
 id uuid PRIMARY KEY,reporter_id uuid NOT NULL REFERENCES users(id),target_type text NOT NULL CHECK(target_type IN ('publication','message')),target_id uuid NOT NULL,
 reason text NOT NULL,evidence_snapshot jsonb NOT NULL,status text NOT NULL DEFAULT 'open',resolution text,resolved_by uuid REFERENCES users(id),resolved_at timestamptz,
 revision integer NOT NULL DEFAULT 1,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(reporter_id,target_type,target_id)
);
CREATE TABLE IF NOT EXISTS referral_links (
 id uuid PRIMARY KEY,publication_id uuid NOT NULL REFERENCES publications(id),owner_id uuid NOT NULL REFERENCES users(id),created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(publication_id,owner_id)
);
CREATE TABLE IF NOT EXISTS referral_attributions (
 user_id uuid PRIMARY KEY REFERENCES users(id),referral_id uuid NOT NULL REFERENCES referral_links(id),visitor_hash text NOT NULL,created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS referral_events (
 id uuid PRIMARY KEY,referral_id uuid NOT NULL REFERENCES referral_links(id),stage text NOT NULL CHECK(stage IN ('visit','registration','enrollment','attendance','inquiry','sale')),
 subject_key text NOT NULL,user_id uuid REFERENCES users(id),is_self boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(referral_id,stage,subject_key)
);
