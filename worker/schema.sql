-- Discord ids are stored as TEXT: they don't fit in a JavaScript number.
CREATE TABLE IF NOT EXISTS guilds (
    guild_id      TEXT PRIMARY KEY,
    channel_id    TEXT,
    role_id       TEXT,
    reminders     TEXT    NOT NULL DEFAULT '2d,3h',
    notify_start  INTEGER NOT NULL DEFAULT 1,
    state         TEXT    NOT NULL DEFAULT '{"matches":{}}',
    channel_error TEXT              -- set when posting fails (missing permissions, deleted channel)
);

CREATE TABLE IF NOT EXISTS follows (
    guild_id TEXT    NOT NULL,
    team_id  INTEGER NOT NULL,
    PRIMARY KEY (guild_id, team_id)
);
CREATE INDEX IF NOT EXISTS follows_team ON follows (team_id);

-- Teams that are followed or ranked. `matches` is the last successful HLTV fetch (JSON array).
CREATE TABLE IF NOT EXISTS teams (
    team_id    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    rank       INTEGER,
    matches    TEXT,
    fetched_at INTEGER,
    error      TEXT
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);
