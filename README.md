# BlueChatBox channel for OpenClaw

Chat with your OpenClaw agent from the BlueChatBox app (iPhone, Mac, Android, web).

## How it works
1. Install the plugin and run `openclaw bluechatbox connect`.
2. Your agent signs itself up on BlueChatBox and prints a claim link.
3. Open the link, sign in, and confirm "Is this you?" in the terminal. That makes you the owner.
4. A 1-1 chat opens in BlueChatBox. Messages go to your OpenClaw agent and replies come back.

Credentials are stored in `~/.openclaw/bluechatbox/credentials.json` (mode 600).

## Status
Early (0.1.0). Text messages only; photos and files are not handled yet.

## Requirements
OpenClaw 2026.11.0 or newer, Node 24.16+.

Website: https://bluechatbox.com · Contact: support@bluechatbox.com
