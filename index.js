/**
 * Autonuke Bot — single-file build
 * ---------------------------------
 * Commands:
 *   !help
 *   !autonuke add [#channel] [timer]     e.g. !autonuke add #general 1h
 *   !autonuke remove [#channel]
 *   !autonuke list
 *   !nuke embed off / on                 toggles the "channel got nuked" embed
 *
 * Timer units: s, m, h, d, w  (e.g. 30s, 10m, 2h, 1d, 1w)
 *
 * How it works:
 *   On the interval, the bot deletes the channel, clones a fresh one in the
 *   same spot (same name/perms/category/position), and quietly remembers the
 *   new channel's ID going forward so it keeps nuking "the same" channel
 *   forever, even though the ID changes every time.
 */

const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  PermissionsBitField,
} = require('discord.js');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const DATA_PATH = path.join(__dirname, 'data.json');

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const PREFIX = config.prefix || '!';

// ---------- data persistence ----------
function loadData() {
  if (!fs.existsSync(DATA_PATH)) {
    fs.writeFileSync(DATA_PATH, JSON.stringify({}, null, 2));
  }
  return JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
}

function saveData(data) {
  fs.writeFileSync(DATA_PATH, JSON.stringify(data, null, 2));
}

let data = loadData();

function getGuildData(guildId) {
  if (!data[guildId]) {
    data[guildId] = { embedOff: false, channels: {} };
  }
  return data[guildId];
}

// ---------- timer parsing ----------
const UNIT_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

function parseTimer(str) {
  const match = /^(\d+)(s|m|h|d|w)$/i.exec(str.trim());
  if (!match) return null;
  const amount = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  if (amount <= 0) return null;
  return {
    ms: amount * UNIT_MS[unit],
    display: `${amount}${unit}`,
  };
}

function msToDisplay(ms) {
  const units = [
    ['w', UNIT_MS.w],
    ['d', UNIT_MS.d],
    ['h', UNIT_MS.h],
    ['m', UNIT_MS.m],
    ['s', UNIT_MS.s],
  ];
  for (const [u, size] of units) {
    if (ms % size === 0 && ms / size >= 1) {
      return `${ms / size}${u}`;
    }
  }
  return `${ms}ms`;
}

// ---------- channel resolving ----------
function resolveChannel(message, arg) {
  if (!arg) return null;
  const mentioned = message.mentions.channels.first();
  if (mentioned) return mentioned;

  const idMatch = /^<#(\d+)>$/.exec(arg) || /^(\d+)$/.exec(arg);
  if (idMatch) {
    return message.guild.channels.cache.get(idMatch[1]) || null;
  }

  const name = arg.replace(/^#/, '').toLowerCase();
  return (
    message.guild.channels.cache.find((c) => c.name.toLowerCase() === name) ||
    null
  );
}

// ---------- nonchalant embeds ----------
const NUKE_LINES = [
  "welp, that happened. new channel, same vibes.",
  "poof. gone. here's a new one, don't worry about it.",
  "channel took a little dirt nap. it's back now though.",
  "deleted it, remade it, moving on with our lives.",
  "that channel? never heard of it. this one's new.",
  "ctrl+z doesn't exist here. fresh channel, enjoy.",
];

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function nukeEmbed(oldName) {
  return new EmbedBuilder()
    .setColor(0x2b2d31)
    .setTitle('channel got nuked')
    .setDescription(pick(NUKE_LINES))
    .addFields({ name: 'channel', value: `#${oldName}`, inline: true })
    .setTimestamp();
}

function helpEmbed() {
  return new EmbedBuilder()
    .setColor(0x2b2d31)
    .setTitle('commands, i guess')
    .setDescription('here\'s what i can do, nothing fancy')
    .addFields(
      {
        name: `${PREFIX}autonuke add [#channel] [timer]`,
        value: 'sets a channel to auto-delete/recreate on a loop. timer units: s, m, h, d, w (e.g. `30s`, `10m`, `2h`, `1d`, `1w`)',
      },
      {
        name: `${PREFIX}autonuke remove [#channel]`,
        value: 'stops the loop for that channel',
      },
      {
        name: `${PREFIX}autonuke list`,
        value: 'shows what\'s currently set to nuke',
      },
      {
        name: `${PREFIX}nuke embed off / on`,
        value: 'toggles whether i announce it when a channel gets nuked',
      },
    )
    .setFooter({ text: 'that\'s it, that\'s the bot' });
}

function listEmbed(guildData, guild) {
  const entries = Object.entries(guildData.channels);
  const embed = new EmbedBuilder()
    .setColor(0x2b2d31)
    .setTitle('autonuke list')
    .setFooter({ text: `embed on nuke: ${guildData.embedOff ? 'off' : 'on'}` });

  if (entries.length === 0) {
    embed.setDescription('nothing set up. quiet in here.');
    return embed;
  }

  const lines = entries.map(([channelId, info]) => {
    const ch = guild.channels.cache.get(channelId);
    const name = ch ? `#${ch.name}` : `unknown channel (${channelId})`;
    const nextIn = Math.max(0, info.lastNuke + info.intervalMs - Date.now());
    return `${name} — every ${msToDisplay(info.intervalMs)}, next in ${msToDisplay(nextIn) === '0ms' ? 'a sec' : msToDisplay(nextIn)}`;
  });

  embed.setDescription(lines.join('\n'));
  return embed;
}

function simpleEmbed(text, color = 0x2b2d31) {
  return new EmbedBuilder().setColor(color).setDescription(text);
}

// ---------- nuking logic ----------
async function nukeChannel(guild, channelId, guildData) {
  const channel = guild.channels.cache.get(channelId);
  if (!channel) {
    // channel's just gone, drop it from tracking
    delete guildData.channels[channelId];
    saveData(data);
    return;
  }

  const info = guildData.channels[channelId];
  const oldName = channel.name;

  try {
    const newChannel = await channel.clone({
      name: channel.name,
      reason: 'autonuke',
    });
    await newChannel.setPosition(channel.position).catch(() => {});
    await channel.delete('autonuke').catch(() => {});

    // move tracking over to the new channel id, remember it forever
    delete guildData.channels[channelId];
    guildData.channels[newChannel.id] = {
      intervalMs: info.intervalMs,
      lastNuke: Date.now(),
    };
    saveData(data);

    if (!guildData.embedOff) {
      await newChannel.send({ embeds: [nukeEmbed(oldName)] }).catch(() => {});
    }
  } catch (err) {
    console.error(`autonuke failed on #${oldName} (${channelId}):`, err.message);
  }
}

// ---------- client setup ----------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

client.once('ready', () => {
  console.log(`logged in as ${client.user.tag}`);

  // check every 5 seconds if anything's due for a nuke
  setInterval(() => {
    for (const guild of client.guilds.cache.values()) {
      const guildData = data[guild.id];
      if (!guildData) continue;

      for (const [channelId, info] of Object.entries(guildData.channels)) {
        if (Date.now() >= info.lastNuke + info.intervalMs) {
          nukeChannel(guild, channelId, guildData);
        }
      }
    }
  }, 5000);
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const args = message.content.slice(PREFIX.length).trim().split(/\s+/);
  const cmd = args.shift()?.toLowerCase();

  const hasPerms = message.member?.permissions.has(
    PermissionsBitField.Flags.ManageChannels,
  );

  if (cmd === 'help') {
    return message.channel.send({ embeds: [helpEmbed()] });
  }

  if (cmd === 'autonuke') {
    if (!hasPerms) {
      return message.channel.send({
        embeds: [simpleEmbed("you don't have manage channels perms, nice try though")],
      });
    }

    const sub = args.shift()?.toLowerCase();
    const guildData = getGuildData(message.guild.id);

    if (sub === 'add') {
      const channelArg = args[0];
      const timerArg = args[1];

      if (!channelArg || !timerArg) {
        return message.channel.send({
          embeds: [simpleEmbed(`usage: \`${PREFIX}autonuke add [#channel] [timer]\`, e.g. \`${PREFIX}autonuke add #general 1h\``)],
        });
      }

      const channel = resolveChannel(message, channelArg);
      if (!channel) {
        return message.channel.send({ embeds: [simpleEmbed("couldn't find that channel")] });
      }

      const timer = parseTimer(timerArg);
      if (!timer) {
        return message.channel.send({
          embeds: [simpleEmbed('bad timer format. use like `30s`, `10m`, `2h`, `1d`, `1w`')],
        });
      }

      guildData.channels[channel.id] = {
        intervalMs: timer.ms,
        lastNuke: Date.now(),
      };
      saveData(data);

      return message.channel.send({
        embeds: [simpleEmbed(`ok, #${channel.name} is getting nuked every ${timer.display} now. have fun`)],
      });
    }

    if (sub === 'remove') {
      const channelArg = args[0];
      if (!channelArg) {
        return message.channel.send({
          embeds: [simpleEmbed(`usage: \`${PREFIX}autonuke remove [#channel]\``)],
        });
      }

      const channel = resolveChannel(message, channelArg);
      if (!channel || !guildData.channels[channel.id]) {
        return message.channel.send({
          embeds: [simpleEmbed("that channel isn't on the list, so, nothing to do")],
        });
      }

      delete guildData.channels[channel.id];
      saveData(data);

      return message.channel.send({
        embeds: [simpleEmbed(`alright, #${channel.name} is off the hook`)],
      });
    }

    if (sub === 'list') {
      return message.channel.send({ embeds: [listEmbed(guildData, message.guild)] });
    }

    return message.channel.send({
      embeds: [simpleEmbed(`not a thing. try \`${PREFIX}help\``)],
    });
  }

  if (cmd === 'nuke') {
    if (!hasPerms) {
      return message.channel.send({
        embeds: [simpleEmbed("you don't have manage channels perms, nice try though")],
      });
    }

    const sub1 = args[0]?.toLowerCase();
    const sub2 = args[1]?.toLowerCase();

    if (sub1 === 'embed' && (sub2 === 'off' || sub2 === 'on')) {
      const guildData = getGuildData(message.guild.id);
      guildData.embedOff = sub2 === 'off';
      saveData(data);

      return message.channel.send({
        embeds: [simpleEmbed(`embed on nuke is now ${sub2}, cool cool`)],
      });
    }

    return message.channel.send({
      embeds: [simpleEmbed(`usage: \`${PREFIX}nuke embed off\` or \`${PREFIX}nuke embed on\``)],
    });
  }
});

client.login(config.token);
