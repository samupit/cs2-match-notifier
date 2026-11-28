// One-time setup, run on your own computer:  npm run register
//  1. registers the slash commands with Discord
//  2. connects the bot to Discord's gateway once (Discord requires this before a bot
//     may post messages; after that the Worker posts over plain HTTPS)
//
// Reads DISCORD_TOKEN and DISCORD_APP_ID from the environment or from worker/.dev.vars.
import { readFileSync, existsSync } from "node:fs";
import { COMMANDS } from "../src/commands-def.js";

const varsFile = new URL("../.dev.vars", import.meta.url);
if (existsSync(varsFile)) {
  for (const line of readFileSync(varsFile, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const { DISCORD_TOKEN, DISCORD_APP_ID } = process.env;
if (!DISCORD_TOKEN || !DISCORD_APP_ID) {
  console.error("Set DISCORD_TOKEN and DISCORD_APP_ID (in worker/.dev.vars or the environment).");
  process.exit(1);
}

const res = await fetch(`https://discord.com/api/v10/applications/${DISCORD_APP_ID}/commands`, {
  method: "PUT",
  headers: { Authorization: `Bot ${DISCORD_TOKEN}`, "Content-Type": "application/json" },
  body: JSON.stringify(COMMANDS),
});
if (!res.ok) {
  console.error(`Registering commands failed: ${res.status} ${await res.text()}`);
  process.exit(1);
}
console.log(`✅ Registered ${COMMANDS.length} slash commands: ${COMMANDS.map((c) => "/" + c.name).join(", ")}`);

await new Promise((resolve, reject) => {
  const ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json");
  const timer = setTimeout(() => { ws.close(); reject(new Error("Gateway timed out")); }, 20000);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.op === 10) {
      ws.send(JSON.stringify({ op: 2, d: { token: DISCORD_TOKEN, intents: 0,
        properties: { os: "linux", browser: "cs2-match-notifier", device: "cs2-match-notifier" } } }));
    } else if (msg.op === 0 && msg.t === "READY") {
      console.log(`✅ Bot ${msg.d.user.username} connected to Discord once (needed before it can post).`);
      clearTimeout(timer); ws.close(); resolve();
    } else if (msg.op === 9) {
      clearTimeout(timer); ws.close(); reject(new Error("Gateway rejected the token"));
    }
  };
  ws.onclose = (ev) => { if (ev.code >= 4000) { clearTimeout(timer); reject(new Error(`Gateway closed: ${ev.code} ${ev.reason}`)); } };
  ws.onerror = () => {};
}).catch((e) => { console.error("⚠️ " + e.message); process.exit(1); });
process.exit(0);
