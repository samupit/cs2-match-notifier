// Talking to Discord over plain HTTPS: verifying incoming interactions and posting messages.
import { human } from "./scheduler.js";

const COLOR = 0xffe500;

const hexToBytes = (hex) => new Uint8Array(hex.match(/.{2}/g).map((b) => parseInt(b, 16)));

/** Discord signs every interaction with Ed25519; reject anything not signed by Discord. */
export async function verifyRequest(request, publicKey) {
  const sig = request.headers.get("X-Signature-Ed25519");
  const timestamp = request.headers.get("X-Signature-Timestamp");
  const body = await request.text();
  if (!sig || !timestamp || !publicKey) return { ok: false, body };
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("Ed25519", key, hexToBytes(sig),
      new TextEncoder().encode(timestamp + body));
    return { ok, body };
  } catch {
    return { ok: false, body };
  }
}

export class DiscordError extends Error {
  constructor(status, body) {
    super(`Discord API ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    try { this.code = JSON.parse(body).code; } catch { this.code = null; }
  }
  /** Errors that won't fix themselves: missing access/permissions, deleted channel. */
  get isChannelProblem() {
    return this.status === 403 || this.status === 404;
  }
  get friendly() {
    if (this.code === 50001 || this.code === 50013 || this.status === 403)
      return "I don't have permission to post there. Give me **View Channel**, **Send Messages** and **Embed Links** in that channel.";
    if (this.code === 10003 || this.status === 404) return "That channel doesn't exist anymore.";
    return this.message;
  }
}

export async function discordApi(env, path, { method = "GET", body } = {}) {
  const base = env.DISCORD_API || "https://discord.com/api/v10";
  const res = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bot ${env.DISCORD_TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "DiscordBot (https://github.com, 1.0) cs2-match-notifier",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new DiscordError(res.status, text);
  return text ? JSON.parse(text) : null;
}

export function sendMessage(env, channelId, { content, embeds, roleId }) {
  return discordApi(env, `/channels/${channelId}/messages`, {
    method: "POST",
    body: { content, embeds, allowed_mentions: { parse: [], roles: roleId ? [roleId] : [] } },
  });
}

// ---- formatting
export const ts = (unix, style = "F") => (unix ? `<t:${unix}:${style}>` : "TBA");

export function notificationEmbed(n, now = Math.floor(Date.now() / 1000)) {
  const m = n.match;
  let title, description;
  if (n.kind === "reminder") {
    const remaining = Math.round(Math.max(m.start - now, 0) / 300) * 300;   // round to 5 min
    title = `📅 Match in ${human(remaining)}`;
    description = `**${m.title}**\nStarts ${ts(m.start)} (${ts(m.start, "R")})`;
  } else if (n.kind === "start") {
    title = "🔴 Match is starting!";
    description = `**${m.title}**\nScheduled start ${ts(m.start, "t")}. Follow it on HLTV ↓`;
  } else if (n.kind === "time_change") {
    title = "⏰ Match time changed";
    description = `**${m.title}**\n~~${ts(n.oldStart)}~~\n➡️ **${ts(m.start)}**` +
      (m.start ? ` (${ts(m.start, "R")})` : "");
  } else {
    title = "❓ Match no longer listed on HLTV";
    description = `**${m.title}** (was ${ts(m.start)}) disappeared from HLTV's schedule. ` +
      "It may have been cancelled or replaced.";
  }
  const embed = { title, description, url: m.url, color: COLOR, footer: { text: "Source: HLTV.org" } };
  if (m.event) embed.fields = [{ name: "Event", value: m.event }];
  return embed;
}

export function notificationMessage(n, roleId) {
  const ping = roleId && n.kind !== "removed";
  return { content: ping ? `<@&${roleId}>` : undefined, embeds: [notificationEmbed(n)], roleId: ping ? roleId : null };
}

export { COLOR };
