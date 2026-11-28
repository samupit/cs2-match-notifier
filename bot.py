"""Discord bot: CS2 match notifications for your favourite team, using HLTV."""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from datetime import datetime, timezone
from pathlib import Path

import discord
from discord import app_commands
from discord.ext import tasks

import hltv
import scheduler

BASE = Path(__file__).resolve().parent
log = logging.getLogger("cs2bot")


# ---------------------------------------------------------------- config
def load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def parse_duration(s: str) -> int:
    """'2d', '3h', '30m', '1d12h' -> seconds."""
    total, units = 0, {"d": 86400, "h": 3600, "m": 60, "s": 1}
    parts = re.findall(r"(\d+)\s*([dhms])", s.lower())
    if not parts:
        raise ValueError(f"Bad duration: {s!r}")
    for n, u in parts:
        total += int(n) * units[u]
    return total


load_dotenv(BASE / ".env")
TOKEN = os.environ["DISCORD_TOKEN"]
CHANNEL_ID = int(os.environ["CHANNEL_ID"])
TEAM_ID = int(os.environ.get("HLTV_TEAM_ID", "4608"))            # 4608 = Natus Vincere
ROLE_ID = int(os.environ["PING_ROLE_ID"]) if os.environ.get("PING_ROLE_ID") else None
POLL_MINUTES = float(os.environ.get("POLL_MINUTES", "10"))
OFFSETS = sorted({parse_duration(x) for x in os.environ.get("REMINDERS", "2d,3h").split(",") if x.strip()},
                 reverse=True)
if os.environ.get("NOTIFY_ON_START", "true").lower() in ("1", "true", "yes"):
    OFFSETS.append(0)
START_GRACE = 20 * 60          # don't post "starting now" if we're >20 min late
STATE_FILE = BASE / os.environ.get("STATE_FILE", "state.json")
COLOR = discord.Color(int(os.environ.get("EMBED_COLOR", "FFE500"), 16))  # NaVi yellow


# ---------------------------------------------------------------- state
def load_state() -> dict:
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            log.exception("state.json is corrupt; starting fresh")
    return {"matches": {}}


def save_state(state: dict) -> None:
    tmp = STATE_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
    tmp.replace(STATE_FILE)


# ---------------------------------------------------------------- formatting
def ts(unix: int | None, style: str = "F") -> str:
    """Discord timestamp: shown in every reader's own timezone."""
    return f"<t:{unix}:{style}>" if unix else "TBA"


def human(seconds: int) -> str:
    d, rem = divmod(seconds, 86400)
    h, rem = divmod(rem, 3600)
    m = rem // 60
    parts = [f"{d} day{'s' * (d != 1)}" if d else "", f"{h} hour{'s' * (h != 1)}" if h else "",
             f"{m} min" if m and not d else ""]
    return " ".join(p for p in parts if p) or "moments"


def build_embed(n: scheduler.Notification, team_name: str) -> discord.Embed:
    m = n.match
    if n.kind == "reminder":
        remaining = max(m["start"] - int(time.time()), 0)
        remaining = (remaining + 150) // 300 * 300          # round to 5 min
        title = f"📅 {team_name} plays in {human(remaining)}"
        desc = f"**{m['title']}**\nStarts {ts(m['start'])} ({ts(m['start'], 'R')})"
    elif n.kind == "start":
        title = f"🔴 {team_name} match is starting!"
        desc = f"**{m['title']}**\nScheduled start {ts(m['start'], 't')}. Watch / follow on HLTV ↓"
    elif n.kind == "time_change":
        title = "⏰ Match time changed"
        desc = (f"**{m['title']}**\n~~{ts(n.old_start)}~~\n➡️ **{ts(m['start'])}**"
                + (f" ({ts(m['start'], 'R')})" if m['start'] else ""))
    else:  # removed
        title = "❓ Match no longer listed on HLTV"
        desc = (f"**{m['title']}** (was {ts(m.get('start'))}) disappeared from {team_name}'s "
                "schedule. It may have been cancelled or replaced.")
    e = discord.Embed(title=title, description=desc, url=m["url"], color=COLOR)
    if m.get("event"):
        e.add_field(name="Event", value=m["event"], inline=False)
    e.set_footer(text="Source: HLTV.org")
    return e


# ---------------------------------------------------------------- bot
class MatchBot(discord.Client):
    def __init__(self) -> None:
        super().__init__(intents=discord.Intents.default())
        self.tree = app_commands.CommandTree(self)
        self.state = load_state()
        self.team_name = self.state.get("team_name") or "Natus Vincere"
        self.last_poll_ok: float | None = None
        self.lock = asyncio.Lock()

    async def setup_hook(self) -> None:
        await self.tree.sync()
        self.poll_loop.change_interval(minutes=POLL_MINUTES)
        self.poll_loop.start()
        self.tick_loop.start()

    async def on_ready(self) -> None:
        log.info("Logged in as %s; team %s; reminders %s", self.user, TEAM_ID, OFFSETS)

    async def channel(self) -> discord.abc.Messageable:
        ch = self.get_channel(CHANNEL_ID) or await self.fetch_channel(CHANNEL_ID)
        return ch  # type: ignore[return-value]

    async def send(self, notes: list[scheduler.Notification]) -> None:
        if not notes:
            return
        ch = await self.channel()
        ping = f"<@&{ROLE_ID}>" if ROLE_ID else None
        for n in notes:
            # Ping the role for reminders/start/time changes, not for "removed".
            content = ping if ping and n.kind != "removed" else None
            await ch.send(content=content, embed=build_embed(n, self.team_name),
                          allowed_mentions=discord.AllowedMentions(roles=True))
            log.info("Sent %s for match %s", n.kind, n.match["id"])

    async def refresh(self) -> int:
        name, matches = await asyncio.to_thread(hltv.get_matches, TEAM_ID)
        async with self.lock:
            if name:
                self.team_name = self.state["team_name"] = name
            notes = scheduler.sync(self.state, matches, int(time.time()), OFFSETS)
            save_state(self.state)
        self.last_poll_ok = time.time()
        await self.send(notes)
        return len(matches)

    @tasks.loop(minutes=10)
    async def poll_loop(self) -> None:
        try:
            n = await self.refresh()
            log.info("HLTV poll ok: %d matches in feed", n)
        except Exception:
            log.exception("HLTV poll failed (will retry next interval)")

    @tasks.loop(seconds=30)
    async def tick_loop(self) -> None:
        async with self.lock:
            notes = scheduler.due_reminders(self.state, int(time.time()), OFFSETS, START_GRACE)
            if notes:
                save_state(self.state)
        try:
            await self.send(notes)
        except Exception:
            log.exception("Failed to post to Discord")

    @poll_loop.before_loop
    @tick_loop.before_loop
    async def _wait_ready(self) -> None:
        await self.wait_until_ready()


bot = MatchBot()


@bot.tree.command(name="nextmatch", description="Show the team's upcoming matches")
async def nextmatch(inter: discord.Interaction) -> None:
    ms = [m for m in scheduler.upcoming(bot.state, int(time.time()))][:5]
    if not ms:
        await inter.response.send_message(f"No upcoming {bot.team_name} matches on HLTV right now.")
        return
    lines = [f"**[{m['title']}]({m['url']})**\n{m.get('event','')}\n{ts(m['start'])} ({ts(m['start'], 'R')})"
             for m in ms]
    e = discord.Embed(title=f"Upcoming {bot.team_name} matches", description="\n\n".join(lines), color=COLOR)
    if bot.last_poll_ok:
        e.set_footer(text="Source: HLTV.org · last checked")
        e.timestamp = datetime.fromtimestamp(bot.last_poll_ok, timezone.utc)
    await inter.response.send_message(embed=e)


@bot.tree.command(name="refresh", description="Check HLTV for schedule changes right now")
@app_commands.default_permissions(manage_guild=True)
async def refresh_cmd(inter: discord.Interaction) -> None:
    await inter.response.defer(ephemeral=True, thinking=True)
    try:
        n = await bot.refresh()
        await inter.followup.send(f"✅ HLTV checked: {n} matches in the feed.", ephemeral=True)
    except Exception as e:
        await inter.followup.send(f"⚠️ HLTV check failed: {e}", ephemeral=True)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    bot.run(TOKEN, log_handler=None)
