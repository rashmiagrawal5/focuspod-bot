# TTLock Token Auto-Refresh System

This system automatically manages your TTLock API access token to prevent expiration issues.

## 🎯 Overview

TTLock access tokens expire after **90 days**. This system provides three ways to automatically refresh your token before it expires:

1. **Automatic check on bot startup** (Recommended - already integrated!)
2. **Manual refresh script** (Run anytime)
3. **Scheduled cron job** (For servers)

---

## ✅ Option 1: Automatic Check on Bot Startup (RECOMMENDED)

**Status: ✅ Already configured in your bot!**

Your bot now automatically checks the token age every time it starts. If the token is 79+ days old (11 days before the 90-day expiry) it refreshes automatically. `index.js` also runs the same check every 10 days, so this does not depend on restarts.

### How it works:
- On bot startup, checks token age from `.ttlock-token-info.json`
- If token is 79+ days old, automatically refreshes it
- Updates `.env` file with new token
- Logs refresh activity to console

### No action needed!
A scheduled check runs every 10 days, so no manual restart is required.

---

## 🔧 Option 2: Manual Refresh Script

Run this anytime to check and refresh your token:

```bash
node auto-refresh-ttlock-token.js
```

### What it does:
- ✅ Checks if token needs refresh (11-day threshold)
- ✅ Only refreshes if needed (safe to run repeatedly)
- ✅ Updates local `.env` file automatically
- ✅ Writes the new token to Google Sheets (no Railway change needed)
- ✅ Creates/updates `.ttlock-token-info.json` tracking file

### Output example:
```
🔄 TTLock Auto Token Refresh
============================================================
📅 Last token refresh: 11/25/2025, 3:00:00 PM
⏱️  Days since refresh: 0
⏳ Token expires in ~90 days

✅ Token is still valid. No refresh needed.
```

---

## ⏰ Option 3: Scheduled Cron Job (For Servers)

Set up automatic daily checks using cron:

### Setup:
```bash
chmod +x setup-token-refresh-cron.sh
./setup-token-refresh-cron.sh
```

This creates a cron job that runs **daily at 2:00 AM** and checks if the token needs refresh.

### Features:
- Runs daily automatically
- Logs to `logs/token-refresh.log`
- Only refreshes when needed (within 11 days of expiry)
- Safe to run even if token is valid

### Manage cron jobs:
```bash
# View current cron jobs
crontab -l

# Edit cron jobs
crontab -e

# View refresh logs
cat logs/token-refresh.log
```

---

## 📋 How Token Tracking Works

The system uses `.ttlock-token-info.json` to track when the token was last refreshed:

```json
{
  "lastRefresh": "2025-11-25T09:30:00.000Z",
  "expiresIn": 7776000,
  "tokenPreview": "19b469adeb..."
}
```

- **lastRefresh**: ISO timestamp of last refresh
- **expiresIn**: Token validity period in seconds (90 days)
- **tokenPreview**: First 10 chars of token (for verification)

---

## 🚀 Railway Deployment

**Nothing writes back to Railway.** A refresh updates Google Sheets only; the
bot reads its token from the sheet at runtime, so no Railway change is needed
after a refresh.

Railway must have `TTLOCK_CLIENT_ID` and `TTLOCK_CLIENT_SECRET`. These are read
on every call and the refresh cannot run without them.

`TTLOCK_ACCESS_TOKEN` is an **optional emergency snapshot**, used only if the
sheet is unreachable on a cold start. It is never auto-updated, so it goes stale
within 90 days — treat it as a backstop, not a source of truth.

> ⚠️ **Do not set `TTLOCK_REFRESH_TOKEN` in Railway.** TTLock returns a *new*
> refresh token on every refresh and it is saved to the sheet. A frozen env copy
> would keep replaying an already-rotated token and eventually break the refresh
> chain. `refreshToken()` reads the sheet first for exactly this reason.

### If the sheet is ever lost
Regenerate tokens and reseed the sheet:
```bash
node get-ttlock-token-simple.js
```

---

## 🔍 Troubleshooting

### Token refresh fails
```bash
# Test token manually
node test-ttlock.js

# Force refresh
node get-ttlock-token-simple.js
```

### Check token age
```bash
# View token info
cat .ttlock-token-info.json

# Check if refresh is needed
node auto-refresh-ttlock-token.js
```

### Reset token tracking
```bash
# Delete tracking file to force refresh check
rm .ttlock-token-info.json

# Restart bot (will initialize new tracking)
npm start
```

---

## 📁 Files

| File | Purpose |
|------|---------|
| `ttlock-token-checker.js` | Startup token check (integrated in bot) |
| `auto-refresh-ttlock-token.js` | Manual/cron refresh script |
| `get-ttlock-token-simple.js` | Direct token generation |
| `test-ttlock.js` | Test TTLock API connection |
| `test-pin-generation.js` | Test PIN generation |
| `.ttlock-token-info.json` | Token age tracking (auto-generated) |
| `setup-token-refresh-cron.sh` | Cron job installer |

---

## ⚙️ Configuration

**Never hardcode account credentials in these scripts or in this file.** The
refresh flow uses the `refresh_token` grant and needs only `TTLOCK_CLIENT_ID`
and `TTLOCK_CLIENT_SECRET`, both read from the environment. There is no reason
for the TTLock account username or password to appear anywhere in the repo.

Tuning constants (`ttlock-token-checker.js`):

```javascript
const REFRESH_THRESHOLD_DAYS = 11; // refresh once the token is 79+ days old
const TOKEN_VALIDITY_DAYS = 90;    // TTLock tokens are valid for 90 days
```

Optional environment override (`ttlock-integration.js`):

| Variable | Default | Purpose |
|---|---|---|
| `TTLOCK_TOKEN_CACHE_TTL_MS` | `3600000` (1 hour) | How long a running process may serve a cached token before re-reading the sheet |

---

## 🎉 Summary

- ✅ Auto-check on every bot startup, plus a scheduled check every 10 days
- ✅ Manual refresh script available
- ✅ Token is valid 90 days; auto-refresh fires at **79 days** (11-day buffer)
- ✅ Google Sheets is the single source of truth for tokens
- ✅ A rotated token is picked up within an hour, without a redeploy
