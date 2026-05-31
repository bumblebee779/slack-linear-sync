# Slack ↔ Linear Sync — Setup Guide

## 1. Slack App Configuration

In your existing Slack app at https://api.slack.com/apps:

### OAuth Scopes (Bot Token)
Make sure these are added under **OAuth & Permissions → Bot Token Scopes**:
- `channels:history`
- `reactions:read`
- `reactions:write`
- `chat:write`

### Event Subscriptions
Under **Event Subscriptions**, enable events and subscribe to:
- `message.channels`
- `reaction_added`

Set the Request URL to: `https://YOUR-RAILWAY-URL.railway.app/slack/events`

### Install / Reinstall the app
After adding scopes, reinstall the app to your workspace to get a fresh Bot Token.

---

## 2. Get your Slack channel IDs

For each of the three channels, right-click the channel name in Slack → **Copy link**. The ID is the last part of the URL (starts with `C`).

---

## 3. Linear API Key

In Linear: **Settings → API → Personal API keys** → Create a key and paste it as `LINEAR_API_KEY`.

---

## 4. Deploy to Railway

1. Push this folder to a GitHub repo
2. Go to https://railway.app → **New Project → Deploy from GitHub**
3. Select your repo
4. Add a **PostgreSQL** plugin (Railway → your project → **+ New** → Database → PostgreSQL)
5. Railway will automatically set `DATABASE_URL`
6. Add all other env vars from `.env.example` under **Variables**

Your server URL will be something like `https://slack-linear-sync-production.up.railway.app`

---

## 5. Linear Webhook

In Linear: **Settings → API → Webhooks** → Create webhook:
- URL: `https://YOUR-RAILWAY-URL.railway.app/linear/webhook`
- Resource types: **Issues**
- Copy the signing secret and set it as `LINEAR_WEBHOOK_SECRET`

---

## 6. Update Slack Event Subscriptions URL

Once Railway is deployed, paste your Railway URL into Slack's Event Subscriptions page and save.

---

## How it works

| Action | Result |
|--------|--------|
| New workflow message in `#issues-*` | Linear ticket created in Todo |
| 🚧 reaction added in Slack | Linear ticket → In Progress |
| ✅ reaction added in Slack | Linear ticket → Done |
| 🚫 reaction added in Slack | Linear ticket → Blocked |
| Linear ticket moved to In Progress | 🚧 added to Slack message |
| Linear ticket moved to Done | ✅ added to Slack message |
| Linear ticket moved to Blocked | 🚫 added to Slack message |
| Developer assigned in Linear | Reply posted in Slack thread |
