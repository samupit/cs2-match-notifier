// CS2 match notifier - Cloudflare Worker.
//   POST /               Discord interactions (slash commands, autocomplete)
//   GET  /api/teams      for the GitHub poller: which teams to fetch
//   POST /api/ingest     from the GitHub poller: fresh HLTV data
//   cron (every minute)  send due reminders; start the GitHub poller every POLL_MINUTES
import * as db from "./db.js";
import {
  COLOR, DiscordError, notificationEmbed, notificationMessage, sendMessage, ts, verifyRequest,
} from "./discord.js";
import {
  dueReminders, forgetTeam, markOverdueAsSent, offsetsFor, parseReminders, sync, upcoming,
} from "./scheduler.js";
import { pollHealth } from "./health.js";

const now = () => Math.floor(Date.now() / 1000);
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === "POST" && url.pathname === "/") return await handleInteraction(request, env, ctx);
      if (url.pathname.startsWith("/api/")) {
        if (!env.INGEST_SECRET || request.headers.get("Authorization") !== `Bearer ${env.INGEST_SECRET}`)
          return json({ error: "unauthorized" }, 401);
        if (request.method === "GET" && url.pathname === "/api/teams") return await apiTeams(env);
        if (request.method === "POST" && url.pathname === "/api/ingest") return await apiIngest(request, env);
      }
      if (request.method === "GET" && url.pathname === "/") return new Response("CS2 match notifier is running.");
      return new Response("Not found", { status: 404 });
    } catch (e) {
      console.error(e);
      return json({ error: String(e?.message ?? e) }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    await sendDueReminders(env);
    await maybeDispatchPoller(env, Number(env.POLL_MINUTES || 10) * 60 - 30);
  },
};

// ------------------------------------------------------------------ notifications
/** Post notifications for one server. Stops (and records why) if the channel is unusable. */
async function deliver(env, guild, notes) {
  if (!notes.length || !guild.channel_id || guild.channel_error) return 0;
  let sent = 0;
  for (const n of notes) {
    try {
      await sendMessage(env, guild.channel_id, notificationMessage(n, guild.role_id));
      sent++;
    } catch (e) {
      console.error(`guild ${guild.guild_id}:`, e.message);
      if (e instanceof DiscordError && e.isChannelProblem) {
        guild.channel_error = e.friendly;
        break;
      }
    }
  }
  return sent;
}

async function sendDueReminders(env) {
  const t = now();
  for (const g of await db.guildsWithChannel(env)) {
    const before = JSON.stringify(g.state);
    const notes = dueReminders(g.state, t, offsetsFor(g));
    if (JSON.stringify(g.state) === before) continue;
    await deliver(env, g, notes);
    await db.saveGuild(env, g);
  }
}

/** Merge all followed teams' latest HLTV data into a server's state. */
async function syncGuild(env, guild, t = now()) {
  const teams = await db.guildTeams(env, guild.guild_id);
  // Wait until every followed team has been fetched once, otherwise its matches look "removed".
  if (teams.some((tm) => tm.matches == null && tm.error !== "not_found")) return [];
  const byId = new Map();
  for (const tm of teams) {
    for (const m of JSON.parse(tm.matches ?? "[]")) {
      const e = byId.get(m.id);
      if (e) e.teams.push(tm.team_id);
      else byId.set(m.id, { ...m, teams: [tm.team_id] });
    }
  }
  return sync(guild.state, [...byId.values()], t, offsetsFor(guild));
}

/** Ask GitHub Actions to run the HLTV poller (if it hasn't been asked within `minGap` s). */
async function maybeDispatchPoller(env, minGap) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return false;
  const t = now();
  const last = Number(await db.getMeta(env, "last_dispatch")) || 0;
  if (t - last < minGap) return false;
  if (!(await db.followedTeamIds(env)).length) return false;
  await db.setMeta(env, "last_dispatch", t);
  const base = env.GITHUB_API || "https://api.github.com";
  const res = await fetch(
    `${base}/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW || "poll.yml"}/dispatches`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json",
        "User-Agent": "cs2-match-notifier", "Content-Type": "application/json",
      },
      body: JSON.stringify({ ref: env.GITHUB_BRANCH || "main" }),
    });
  const err = res.ok ? "" : `GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`;
  if (err) console.error(err);
  await db.setMeta(env, "dispatch_error", err);
  return res.ok;
}

// ------------------------------------------------------------------ poller API
async function apiTeams(env) {
  const rankingAt = Number(await db.getMeta(env, "ranking_at")) || 0;
  return json({ team_ids: await db.followedTeamIds(env), ranking_stale: now() - rankingAt > 86400 });
}

async function apiIngest(request, env) {
  const { teams = [], ranking = null } = await request.json();
  const t = now();
  const stmts = [];

  if (Array.isArray(ranking) && ranking.length) {
    stmts.push(env.DB.prepare("UPDATE teams SET rank = NULL"));
    for (const r of ranking) {
      stmts.push(env.DB.prepare(
        `INSERT INTO teams (team_id, name, rank) VALUES (?1, ?2, ?3)
         ON CONFLICT (team_id) DO UPDATE SET rank = ?3,
           name = CASE WHEN fetched_at IS NULL THEN ?2 ELSE name END`).bind(r.id, r.name, r.rank));
    }
    stmts.push(db.setMetaStmt(env, "ranking_at", t));
  }
  const okIds = [];
  for (const tm of teams) {
    if (tm.ok) {
      okIds.push(tm.id);
      const matches = tm.matches.map((m) => ({ id: String(m.id), start: m.start, title: m.title, event: m.event, url: m.url }));
      stmts.push(env.DB.prepare(
        `INSERT INTO teams (team_id, name, matches, fetched_at, error) VALUES (?1, ?2, ?3, ?4, NULL)
         ON CONFLICT (team_id) DO UPDATE SET name = coalesce(?2, name), matches = ?3, fetched_at = ?4, error = NULL`,
      ).bind(tm.id, tm.name || `Team #${tm.id}`, JSON.stringify(matches), t));
    } else {
      stmts.push(env.DB.prepare("UPDATE teams SET error = ? WHERE team_id = ?").bind(tm.error || "error", tm.id));
    }
  }
  stmts.push(db.setMetaStmt(env, "last_ingest", t));

  // Track how long HLTV has been failing, so one-off hiccups don't email anyone.
  const allFailed = teams.length > 0 && teams.every((tm) => !tm.ok && tm.error !== "not_found");
  const health = pollHealth({
    failSince: Number(await db.getMeta(env, "poll_fail_since")) || 0,
    lastAlert: Number(await db.getMeta(env, "poll_last_alert")) || 0,
  }, allFailed, t);
  stmts.push(db.setMetaStmt(env, "poll_fail_since", health.failSince));
  stmts.push(db.setMetaStmt(env, "poll_last_alert", health.lastAlert));
  await env.DB.batch(stmts);

  let notified = 0;
  const guilds = await db.guildsFollowing(env, okIds);
  for (const g of guilds) {
    const notes = await syncGuild(env, g, t);
    notified += await deliver(env, g, notes);
    await db.saveGuild(env, g);
  }
  return json({ ok: true, teams_updated: okIds.length, guilds_synced: guilds.length, notifications: notified,
    failing_since: health.failSince || null, alert: health.alert });
}

// ------------------------------------------------------------------ interactions
const reply = (content, { embeds, ephemeral = true } = {}) => ({
  type: 4, data: { content, embeds, flags: ephemeral ? 64 : 0, allowed_mentions: { parse: [] } },
});

async function handleInteraction(request, env, ctx) {
  const { ok, body } = await verifyRequest(request, env.DISCORD_PUBLIC_KEY);
  if (!ok) return new Response("Invalid request signature", { status: 401 });
  const i = JSON.parse(body);
  if (i.type === 1) return json({ type: 1 });                                   // PING
  if (!i.guild_id) return json(reply("Please use this command in a server."));
  if (i.type === 4) return json({ type: 8, data: { choices: await autocomplete(env, i) } });
  if (i.type === 2) {
    try {
      return json(await runCommand(env, ctx, i));
    } catch (e) {
      console.error(e);
      return json(reply(`⚠️ Something went wrong: ${e.message}`));
    }
  }
  return json({ error: "unsupported interaction" }, 400);
}

function subcommand(i) {
  const sub = i.data.options?.[0];
  const opts = Object.fromEntries((sub?.options ?? []).map((o) => [o.name, o]));
  return { name: sub?.name, opts, focused: (sub?.options ?? []).find((o) => o.focused) };
}

const TEAM_INPUT = /^(?:https?:\/\/)?(?:www\.)?(?:hltv\.org\/team\/)?(\d{1,7})(?:\/([\w-]+))?\/?(?:[?#].*)?$/i;
const slugToName = (slug) => slug?.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");

async function autocomplete(env, i) {
  const { name, focused } = subcommand(i);
  const q = String(focused?.value ?? "").trim();
  if (name === "follow") {
    const choices = [];
    const link = q.match(TEAM_INPUT);
    if (link) {
      const row = await db.getTeam(env, Number(link[1]));
      const label = row?.name ?? slugToName(link[2]) ?? `HLTV team #${link[1]}`;
      choices.push({ name: `${label} (from link)`.slice(0, 100), value: `${link[1]}/${link[2] ?? ""}`.slice(0, 100) });
    }
    for (const t of await db.searchTeams(env, q, 25 - choices.length)) {
      choices.push({ name: t.rank ? `${t.name}  ·  #${t.rank} in HLTV ranking` : t.name, value: String(t.team_id) });
    }
    return choices;
  }
  if (name === "unfollow") {
    return (await db.guildTeams(env, i.guild_id))
      .filter((t) => t.name.toLowerCase().includes(q.toLowerCase()))
      .slice(0, 25).map((t) => ({ name: t.name, value: String(t.team_id) }));
  }
  return [];
}

/** Turn what the user typed/picked into {id, name}, or null. */
async function resolveTeam(env, input) {
  const s = String(input).trim();
  const link = s.match(TEAM_INPUT);
  if (link) {
    const id = Number(link[1]);
    const row = await db.getTeam(env, id);
    return { id, name: row?.name ?? slugToName(link[2]) ?? `Team #${id}`, row };
  }
  const found = await db.searchTeams(env, s, 2);
  const exact = found.find((t) => t.name.toLowerCase() === s.toLowerCase());
  const pick = exact ?? (found.length === 1 ? found[0] : null);
  return pick ? { id: pick.team_id, name: pick.name, row: await db.getTeam(env, pick.team_id) } : null;
}

const fmtOffset = (o) => {
  const d = Math.floor(o / 86400), h = Math.floor((o % 86400) / 3600), m = Math.floor((o % 3600) / 60);
  return `${d ? d + "d" : ""}${h ? h + "h" : ""}${m ? m + "m" : ""}`;
};

async function runCommand(env, ctx, i) {
  const guild = await db.getGuild(env, i.guild_id);
  if (i.data.name === "nextmatch") return nextMatch(env, guild);
  const { name, opts } = subcommand(i);
  const t = now();

  switch (name) {
    case "setup": {
      const channelId = opts.channel.value;
      const teams = await db.guildTeams(env, guild.guild_id);
      try {
        await sendMessage(env, channelId, { embeds: [{
          color: COLOR, title: "✅ CS2 match notifications will be posted here",
          description: teams.length ? `Following: ${teams.map((x) => `**${x.name}**`).join(", ")}`
            : "No teams followed yet. An admin can add one with `/cs2 follow`.",
        }] });
      } catch (e) {
        if (e instanceof DiscordError) return reply(`⚠️ Couldn't post in <#${channelId}>. ${e.friendly}`);
        throw e;
      }
      guild.channel_id = channelId;
      guild.channel_error = null;
      if (opts.ping_role) guild.role_id = opts.ping_role.value;
      await db.saveGuild(env, guild);
      return reply(`✅ Notifications will go to <#${channelId}>` +
        (guild.role_id ? ` and ping <@&${guild.role_id}>.` : ".") +
        (teams.length ? "" : "\nNext step: `/cs2 follow` a team."));
    }

    case "follow": {
      const team = await resolveTeam(env, opts.team.value);
      if (!team) return reply("❓ I couldn't find that team. Pick one from the list, or paste its HLTV link " +
        "(open the team on hltv.org and copy the address, e.g. `https://www.hltv.org/team/4608/natus-vincere`).");
      const current = await db.guildTeams(env, guild.guild_id);
      if (current.some((x) => x.team_id === team.id)) return reply(`You already follow **${team.name}**.`);
      if (current.length >= db.MAX_TEAMS_PER_GUILD)
        return reply(`A server can follow at most ${db.MAX_TEAMS_PER_GUILD} teams. Use \`/cs2 unfollow\` first.`);
      await db.saveGuild(env, guild);                       // make sure the server row exists
      await db.follow(env, guild.guild_id, team.id, team.name);
      let extra;
      if (team.row?.fetched_at) {
        await syncGuild(env, guild, t);
        await db.saveGuild(env, guild);
        extra = "Use `/nextmatch` to see their schedule.";
      } else {
        ctx.waitUntil(maybeDispatchPoller(env, 120).catch(console.error));
        extra = "I'll fetch their schedule from HLTV within a few minutes.";
      }
      return reply(`✅ Now following **${team.name}**. ${extra}` +
        (guild.channel_id ? "" : "\nNext step: `/cs2 setup` to choose the notification channel."));
    }

    case "unfollow": {
      const id = Number(String(opts.team.value).match(/\d+/)?.[0]);
      const team = (await db.guildTeams(env, guild.guild_id)).find((x) => x.team_id === id);
      if (!team) return reply("This server doesn't follow that team. See `/cs2 settings`.");
      await db.unfollow(env, guild.guild_id, id);
      forgetTeam(guild.state, id);
      await db.saveGuild(env, guild);
      return reply(`✅ No longer following **${team.name}**.`);
    }

    case "reminders": {
      let offsets;
      try { offsets = parseReminders(opts.times.value); } catch (e) { return reply(`⚠️ ${e.message}`); }
      guild.reminders = offsets.map(fmtOffset).join(",");
      if (opts.at_start) guild.notify_start = opts.at_start.value;
      markOverdueAsSent(guild.state, t, offsetsFor(guild));
      await db.saveGuild(env, guild);
      return reply(`✅ Reminders: **${offsets.map(fmtOffset).join(", ")}** before each match` +
        (guild.notify_start ? ", and when it starts." : " (no message at the start)."));
    }

    case "ping": {
      guild.role_id = opts.role?.value ?? null;
      await db.saveGuild(env, guild);
      return reply(guild.role_id ? `✅ Notifications will ping <@&${guild.role_id}>.` : "✅ Notifications won't ping anyone.");
    }

    case "settings": return reply(undefined, { embeds: [await settingsEmbed(env, guild)] });

    case "test": {
      if (!guild.channel_id) return reply("Set a channel first with `/cs2 setup`.");
      const next = upcoming(guild.state, t).find((m) => m.start && m.start > t);
      const match = next ?? { title: "Natus Vincere vs Example (BO3)", event: "Example Event", start: t + 2 * 86400,
        url: "https://www.hltv.org/matches" };
      const embed = notificationEmbed({ kind: "reminder", match });
      embed.title = `🧪 Test · ${embed.title}`;
      try {
        await sendMessage(env, guild.channel_id, { embeds: [embed] });
      } catch (e) {
        if (e instanceof DiscordError) {
          if (e.isChannelProblem) { guild.channel_error = e.friendly; await db.saveGuild(env, guild); }
          return reply(`⚠️ Couldn't post in <#${guild.channel_id}>. ${e.friendly}`);
        }
        throw e;
      }
      if (guild.channel_error) { guild.channel_error = null; await db.saveGuild(env, guild); }
      return reply(`✅ Test notification posted in <#${guild.channel_id}>.`);
    }
  }
  return reply("Unknown command.");
}

async function settingsEmbed(env, guild) {
  const teams = await db.guildTeams(env, guild.guild_id);
  const teamLines = teams.map((x) => {
    const status = x.error === "not_found" ? " ⚠️ not found on HLTV"
      : x.fetched_at == null ? " ⏳ waiting for first HLTV check" : "";
    return `• [${x.name}](https://www.hltv.org/team/${x.team_id}/_)${status}`;
  });
  const lastIngest = Number(await db.getMeta(env, "last_ingest")) || null;
  const offs = offsetsFor(guild).filter((o) => o > 0).map(fmtOffset).join(", ");
  const fields = [
    { name: "Channel", value: guild.channel_id ? `<#${guild.channel_id}>` : "Not set: use `/cs2 setup`", inline: true },
    { name: "Ping", value: guild.role_id ? `<@&${guild.role_id}>` : "Nobody", inline: true },
    { name: "Reminders", value: `${offs} before${guild.notify_start ? " + at start" : ""}`, inline: true },
    { name: `Teams (${teams.length}/${db.MAX_TEAMS_PER_GUILD})`, value: teamLines.join("\n") || "None: use `/cs2 follow`" },
  ];
  if (guild.channel_error) fields.push({ name: "⚠️ Problem", value: `${guild.channel_error}\nFix it, then run \`/cs2 test\`.` });
  fields.push({ name: "Last HLTV check", value: lastIngest ? `${ts(lastIngest, "R")}` : "Not yet" });
  return { title: "CS2 notifier settings", color: COLOR, fields };
}

async function nextMatch(env, guild) {
  const teams = await db.guildTeams(env, guild.guild_id);
  if (!teams.length) return reply("This server doesn't follow any team yet. An admin can use `/cs2 follow`.");
  const ms = upcoming(guild.state, now()).slice(0, 5);
  if (!ms.length) {
    const names = teams.map((x) => `**${x.name}**`).join(", ");
    return reply(`No upcoming matches on HLTV for ${names} right now.`, { ephemeral: false });
  }
  const description = ms.map((m) =>
    `**[${m.title}](${m.url})**\n${m.event ? m.event + "\n" : ""}${ts(m.start)}${m.start ? ` (${ts(m.start, "R")})` : ""}`,
  ).join("\n\n");
  return reply(undefined, { ephemeral: false, embeds: [{ title: "Upcoming matches", description, color: COLOR,
    footer: { text: "Source: HLTV.org" } }] });
}
