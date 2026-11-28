// D1 (SQLite) access.
export const MAX_TEAMS_PER_GUILD = 10;

const parseGuild = (row) => ({ ...row, notify_start: !!row.notify_start, state: JSON.parse(row.state) });

export async function getGuild(env, guildId) {
  const row = await env.DB.prepare("SELECT * FROM guilds WHERE guild_id = ?").bind(guildId).first();
  return row ? parseGuild(row) : {
    guild_id: guildId, channel_id: null, role_id: null, reminders: "2d,3h",
    notify_start: true, state: { matches: {} }, channel_error: null,
  };
}

export function saveGuildStmt(env, g) {
  return env.DB.prepare(
    `INSERT INTO guilds (guild_id, channel_id, role_id, reminders, notify_start, state, channel_error)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT (guild_id) DO UPDATE SET channel_id = ?2, role_id = ?3, reminders = ?4,
       notify_start = ?5, state = ?6, channel_error = ?7`,
  ).bind(g.guild_id, g.channel_id, g.role_id, g.reminders, g.notify_start ? 1 : 0,
    JSON.stringify(g.state), g.channel_error);
}

export const saveGuild = (env, g) => saveGuildStmt(env, g).run();

export async function guildsWithChannel(env) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM guilds WHERE channel_id IS NOT NULL AND channel_error IS NULL").all();
  return results.map(parseGuild);
}

export async function guildsFollowing(env, teamIds) {
  if (!teamIds.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT * FROM guilds WHERE guild_id IN
       (SELECT guild_id FROM follows WHERE team_id IN (SELECT value FROM json_each(?)))`,
  ).bind(JSON.stringify(teamIds)).all();
  return results.map(parseGuild);
}

export async function guildTeams(env, guildId) {
  const { results } = await env.DB.prepare(
    `SELECT t.* FROM follows f JOIN teams t ON t.team_id = f.team_id
     WHERE f.guild_id = ? ORDER BY t.name COLLATE NOCASE`).bind(guildId).all();
  return results;
}

export const getTeam = (env, teamId) =>
  env.DB.prepare("SELECT * FROM teams WHERE team_id = ?").bind(teamId).first();

const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => "\\" + c);

export async function searchTeams(env, query, limit = 25) {
  const { results } = await env.DB.prepare(
    `SELECT team_id, name, rank FROM teams WHERE name LIKE ? ESCAPE '\\'
     ORDER BY lower(name) = lower(?) DESC, rank IS NULL, rank, name COLLATE NOCASE LIMIT ?`,
  ).bind(`%${likeEscape(query)}%`, query, limit).all();
  return results;
}

export async function followedTeamIds(env) {
  const { results } = await env.DB.prepare("SELECT DISTINCT team_id FROM follows").all();
  return results.map((r) => r.team_id);
}

export async function follow(env, guildId, teamId, provisionalName) {
  await env.DB.batch([
    env.DB.prepare("INSERT INTO teams (team_id, name) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .bind(teamId, provisionalName),
    env.DB.prepare("INSERT OR IGNORE INTO follows (guild_id, team_id) VALUES (?, ?)").bind(guildId, teamId),
  ]);
}

export const unfollow = (env, guildId, teamId) =>
  env.DB.prepare("DELETE FROM follows WHERE guild_id = ? AND team_id = ?").bind(guildId, teamId).run();

export async function getMeta(env, key) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first();
  return row?.value ?? null;
}

export const setMetaStmt = (env, key, value) =>
  env.DB.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2")
    .bind(key, String(value));

export const setMeta = (env, key, value) => setMetaStmt(env, key, value).run();
