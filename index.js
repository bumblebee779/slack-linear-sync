require('dotenv').config();
const { App, ExpressReceiver } = require('@slack/bolt');
const { LinearClient } = require('@linear/sdk');
const { Pool } = require('pg');
const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const receiver = new ExpressReceiver({
  signingSecret: process.env.SLACK_SIGNING_SECRET,
});

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  receiver,
});

const linear = new LinearClient({ apiKey: process.env.LINEAR_API_KEY });

const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('localhost')
    ? false
    : { rejectUnauthorized: false },
});

// ---------------------------------------------------------------------------
// Channel config — maps Slack channel ID → Linear team/project
// ---------------------------------------------------------------------------

const CHANNELS = {
  [process.env.SLACK_CHANNEL_GUSTO]: {
    name: 'issues-gusto',
    teamId: process.env.LINEAR_TEAM_GUSTO,
    projectId: process.env.LINEAR_PROJECT_GUSTO,
  },
  [process.env.SLACK_CHANNEL_FLEX_PAYROLL]: {
    name: 'issues-flex-payroll',
    teamId: process.env.LINEAR_TEAM_FLEX_PAYROLL,
    projectId: process.env.LINEAR_PROJECT_FLEX_PAYROLL,
  },
  [process.env.SLACK_CHANNEL_FLEX_NONPAYROLL]: {
    name: 'issues-flex-nonpayroll',
    teamId: process.env.LINEAR_TEAM_FLEX_NONPAYROLL,
    projectId: process.env.LINEAR_PROJECT_FLEX_NONPAYROLL,
  },
};

// Emoji ↔ Linear status key
const REACTION_TO_STATUS = {
  'work-in-progress': 'inProgress',
  white_check_mark: 'done',
  no_entry_sign: 'blocked',
};

const STATUS_TO_REACTION = {
  inProgress: 'work-in-progress',
  done: 'white_check_mark',
  blocked: 'no_entry_sign',
};

// Will be populated on startup: { teamId: { todo, inProgress, blocked, done } }
const STATUS_IDS = {};

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

async function initDB() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS issue_map (
      slack_channel_id TEXT NOT NULL,
      slack_ts         TEXT NOT NULL,
      linear_issue_id  TEXT NOT NULL,
      PRIMARY KEY (slack_channel_id, slack_ts)
    )
  `);
  console.log('DB ready');
}

async function storeMapping(channelId, ts, linearIssueId) {
  await db.query(
    `INSERT INTO issue_map (slack_channel_id, slack_ts, linear_issue_id)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [channelId, ts, linearIssueId]
  );
}

async function getLinearIssueId(channelId, ts) {
  const { rows } = await db.query(
    'SELECT linear_issue_id FROM issue_map WHERE slack_channel_id=$1 AND slack_ts=$2',
    [channelId, ts]
  );
  return rows[0]?.linear_issue_id ?? null;
}

async function getSlackInfo(linearIssueId) {
  const { rows } = await db.query(
    'SELECT slack_channel_id, slack_ts FROM issue_map WHERE linear_issue_id=$1',
    [linearIssueId]
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Linear status ID cache
// ---------------------------------------------------------------------------

async function fetchStatusIds() {
  const seen = new Set();
  for (const ch of Object.values(CHANNELS)) {
    if (!ch.teamId || seen.has(ch.teamId)) continue;
    seen.add(ch.teamId);

    const team = await linear.team(ch.teamId);
    const states = await team.states();
    const map = {};
    for (const s of states.nodes) {
      const key = s.name.toLowerCase().replace(/\s+/g, '');
      if (key === 'todo') map.todo = s.id;
      else if (key === 'inprogress') map.inProgress = s.id;
      else if (key === 'blocked') map.blocked = s.id;
      else if (key === 'done') map.done = s.id;
    }
    STATUS_IDS[ch.teamId] = map;
    console.log(`Fetched statuses for team ${ch.teamId}:`, map);
  }
}

// ---------------------------------------------------------------------------
// Slack → Linear: new message creates a ticket
// ---------------------------------------------------------------------------

app.event('message', async ({ event }) => {
  const channel = CHANNELS[event.channel];
  if (!channel) return;

  // Ignore edits, deletions, thread replies
  if (event.subtype && event.subtype !== 'bot_message') return;
  if (event.thread_ts && event.thread_ts !== event.ts) return; // skip thread replies

  // Only process messages from the "Report GLaaS Issue" workflow bot
  if (event.subtype === 'bot_message') {
    const botName = event.username ?? event.bot_profile?.name ?? '';
    if (!botName.toLowerCase().includes('report glaas issue')) return;
  }

  const teamId = channel.teamId;
  const statusId = STATUS_IDS[teamId]?.todo;

  try {
    const result = await linear.createIssue({
      teamId,
      ...(channel.projectId ? { projectId: channel.projectId } : {}),
      title: (event.text ?? '').replace(/<[^>]+>/g, '').slice(0, 200) || 'New issue from Slack',
      description: `**Reported via Slack #${channel.name}**\n\n${event.text ?? ''}`,
      ...(statusId ? { stateId: statusId } : {}),
    });

    const issue = await result.issue;
    await storeMapping(event.channel, event.ts, issue.id);
    console.log(`✅ Created ${issue.identifier} for Slack ${event.ts}`);
  } catch (err) {
    console.error('Error creating Linear issue:', err.message);
  }
});

// ---------------------------------------------------------------------------
// Slack → Linear: reaction added updates ticket status
// ---------------------------------------------------------------------------

app.event('reaction_added', async ({ event }) => {
  const statusKey = REACTION_TO_STATUS[event.reaction];
  if (!statusKey) return;

  const channel = CHANNELS[event.item.channel];
  if (!channel) return;

  const linearIssueId = await getLinearIssueId(event.item.channel, event.item.ts);
  if (!linearIssueId) return;

  const statusId = STATUS_IDS[channel.teamId]?.[statusKey];
  if (!statusId) return;

  try {
    await linear.updateIssue(linearIssueId, { stateId: statusId });
    console.log(`✅ Updated ${linearIssueId} → ${statusKey}`);
  } catch (err) {
    console.error('Error updating Linear issue:', err.message);
  }
});

// ---------------------------------------------------------------------------
// Linear → Slack: webhook handles status changes and assignee updates
// ---------------------------------------------------------------------------

receiver.router.post('/linear/webhook', async (req, res) => {
  // Verify signature
  const secret = process.env.LINEAR_WEBHOOK_SECRET;
  if (secret) {
    const sig = req.headers['linear-signature'];
    const hmac = crypto
      .createHmac('sha256', secret)
      .update(JSON.stringify(req.body))
      .digest('hex');
    if (sig !== hmac) {
      console.warn('Invalid Linear webhook signature');
      return res.status(401).send('Unauthorized');
    }
  }

  res.status(200).send('OK'); // Respond fast, process async

  const { type, data, updatedFrom } = req.body;
  if (type !== 'Issue' || !data) return;

  const slackInfo = await getSlackInfo(data.id);
  if (!slackInfo) return;

  const { slack_channel_id, slack_ts } = slackInfo;
  const channel = CHANNELS[slack_channel_id];
  if (!channel) return;

  const statuses = STATUS_IDS[channel.teamId] ?? {};

  // Status changed → update Slack reaction
  if (updatedFrom?.stateId && data.stateId !== updatedFrom.stateId) {
    let newReaction = null;
    if (data.stateId === statuses.inProgress) newReaction = 'construction';
    else if (data.stateId === statuses.done) newReaction = 'white_check_mark';
    else if (data.stateId === statuses.blocked) newReaction = 'no_entry_sign';

    // Remove old status reactions
    for (const r of Object.values(STATUS_TO_REACTION)) {
      if (r === newReaction) continue;
      try {
        await app.client.reactions.remove({
          channel: slack_channel_id,
          timestamp: slack_ts,
          name: r,
        });
      } catch (_) {} // Fine if reaction wasn't there
    }

    if (newReaction) {
      try {
        await app.client.reactions.add({
          channel: slack_channel_id,
          timestamp: slack_ts,
          name: newReaction,
        });
        console.log(`✅ Added :${newReaction}: to Slack message ${slack_ts}`);
      } catch (err) {
        if (!err.message?.includes('already_reacted')) {
          console.error('Error adding Slack reaction:', err.message);
        }
      }
    }
  }

  // Assignee added → post to Slack thread
  if (!updatedFrom?.assigneeId && data.assigneeId) {
    try {
      const assignee = await linear.user(data.assigneeId);
      await app.client.chat.postMessage({
        channel: slack_channel_id,
        thread_ts: slack_ts,
        text: `🙋 Assigned to *${assignee.name}*`,
      });
      console.log(`✅ Notified Slack thread of assignee ${assignee.name}`);
    } catch (err) {
      console.error('Error posting assignee notification:', err.message);
    }
  }
});

// Health check
receiver.router.get('/health', (_, res) => res.send('OK'));

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

(async () => {
  try {
    await initDB();
    await fetchStatusIds();
    const port = process.env.PORT || 3000;
    await app.start(port);
    console.log(`⚡ Slack-Linear sync server running on port ${port}`);
  } catch (err) {
    console.error('Failed to start:', err);
    process.exit(1);
  }
})();
