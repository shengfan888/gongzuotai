-- Also covers a running preview that applied 017 before the final public-library metadata was added.
ALTER TABLE publications ADD COLUMN IF NOT EXISTS public_details jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS referral_attributions_link ON referral_attributions(referral_id);
