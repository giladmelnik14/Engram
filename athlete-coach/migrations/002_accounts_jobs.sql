-- Email verification and password reset, shared rate limits, a durable job
-- queue, and the receive time used to expire cached Strava data.

ALTER TABLE users ADD COLUMN email_verified_at timestamptz;

CREATE TABLE email_tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX email_tokens_user ON email_tokens(user_id);

CREATE TABLE rate_limits (
  key      text PRIMARY KEY,
  count    integer NOT NULL,
  reset_at timestamptz NOT NULL
);

CREATE TABLE jobs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL,
  payload      jsonb NOT NULL,
  run_at       timestamptz NOT NULL DEFAULT now(),
  attempts     integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_error   text,
  failed_at    timestamptz
);
CREATE INDEX jobs_due ON jobs(run_at) WHERE failed_at IS NULL;

ALTER TABLE workouts ADD COLUMN received_at timestamptz;
UPDATE workouts SET received_at = (data->>'receivedAt')::timestamptz;
ALTER TABLE workouts ALTER COLUMN received_at SET NOT NULL;
CREATE INDEX workouts_provider_received ON workouts(provider, received_at);
CREATE INDEX checkins_workout ON checkins(workout_id);
