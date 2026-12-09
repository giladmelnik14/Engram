-- Stride Coach schema. Each table keeps the full record in `data` (jsonb) and
-- promotes the fields we look up or constrain on to real columns.

CREATE TABLE users (
  id            text PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE athletes (
  id                text PRIMARY KEY,
  user_id           text NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  device_token_hash text UNIQUE,
  data              jsonb NOT NULL
);

CREATE TABLE provider_links (
  provider         text NOT NULL,
  provider_user_id text NOT NULL,
  athlete_id       text NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  data             jsonb NOT NULL,
  PRIMARY KEY (provider, provider_user_id),
  UNIQUE (athlete_id, provider)
);

CREATE TABLE workouts (
  id          text PRIMARY KEY,
  athlete_id  text NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  provider    text NOT NULL,
  external_id text NOT NULL,
  start_time  timestamptz NOT NULL,
  data        jsonb NOT NULL,
  UNIQUE (provider, external_id)
);
CREATE INDEX workouts_athlete_start ON workouts(athlete_id, start_time DESC);

CREATE TABLE plans (
  athlete_id text PRIMARY KEY REFERENCES athletes(id) ON DELETE CASCADE,
  data       jsonb NOT NULL
);

CREATE TABLE checkins (
  id         text PRIMARY KEY,
  athlete_id text NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  workout_id text NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
  status     text NOT NULL,
  created_at timestamptz NOT NULL,
  data       jsonb NOT NULL
);
CREATE INDEX checkins_athlete_created ON checkins(athlete_id, created_at DESC);

CREATE TABLE push_subscriptions (
  endpoint   text PRIMARY KEY,
  athlete_id text NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  data       jsonb NOT NULL
);
CREATE INDEX push_athlete ON push_subscriptions(athlete_id);

CREATE TABLE oauth_states (
  state      text PRIMARY KEY,
  athlete_id text NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  provider   text NOT NULL,
  data       jsonb NOT NULL,
  expires_at timestamptz NOT NULL
);
