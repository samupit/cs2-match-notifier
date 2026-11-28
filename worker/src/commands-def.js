// Slash command definitions. Registered with Discord by `npm run register`.
const SUB = 1, STRING = 3, BOOLEAN = 5, CHANNEL = 7, ROLE = 8;
const GUILD_TEXT = 0, GUILD_ANNOUNCEMENT = 5;
const MANAGE_GUILD = String(1 << 5);

export const COMMANDS = [
  {
    name: "cs2",
    description: "Set up CS2 match notifications for this server",
    default_member_permissions: MANAGE_GUILD,   // admins only (server owners can change this)
    contexts: [0],                              // servers only, not DMs
    options: [
      {
        type: SUB, name: "setup", description: "Choose the channel for match notifications",
        options: [
          { type: CHANNEL, name: "channel", description: "Where to post", required: true,
            channel_types: [GUILD_TEXT, GUILD_ANNOUNCEMENT] },
          { type: ROLE, name: "ping_role", description: "Role to @mention in notifications (optional)" },
        ],
      },
      {
        type: SUB, name: "follow", description: "Follow a team",
        options: [{ type: STRING, name: "team", required: true, autocomplete: true,
          description: "Team name, or the team's HLTV link (hltv.org/team/...)" }],
      },
      {
        type: SUB, name: "unfollow", description: "Stop following a team",
        options: [{ type: STRING, name: "team", description: "Team", required: true, autocomplete: true }],
      },
      {
        type: SUB, name: "reminders", description: "When to remind before a match",
        options: [
          { type: STRING, name: "times", required: true,
            description: "Comma separated, e.g. 2d,3h or 1d,6h,30m (max 5)" },
          { type: BOOLEAN, name: "at_start", description: "Also post when the match starts (default: yes)" },
        ],
      },
      {
        type: SUB, name: "ping", description: "Set or clear the role that gets @mentioned",
        options: [{ type: ROLE, name: "role", description: "Leave empty to stop pinging" }],
      },
      { type: SUB, name: "settings", description: "Show this server's settings" },
      { type: SUB, name: "test", description: "Post a test notification in the notification channel" },
    ],
  },
  {
    name: "nextmatch",
    description: "Show upcoming matches of the teams this server follows",
    contexts: [0],
  },
];
