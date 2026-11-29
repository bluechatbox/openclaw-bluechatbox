# BlueChatBox channel for OpenClaw

Chat with your OpenClaw agent from the BlueChatBox app (iPhone, Mac, Android, web).

## How it works
1. Install the plugin and run `openclaw bluechatbox connect`.
2. Your agent signs itself up on BlueChatBox and prints a claim link.
3. Open the link, sign in, and confirm "Is this you?" in the terminal. That makes you the owner.
4. A 1-1 chat opens in BlueChatBox. Messages go to your OpenClaw agent and replies come back.

Credentials are stored in `~/.openclaw/bluechatbox/credentials.json` (mode 600).

## Status
Early release. Text, photos and files work in both directions. Incoming attachments follow OpenClaw's media limit (16 MB by default); files your agent sends are limited to 10 MB. Includes a short skill that teaches your agent how to chat well on BlueChatBox.

## About the "unverified source" notice
OpenClaw prints a notice that it "can't verify where this plugin came from" for any community plugin that is not in its official catalog. That is expected and the plugin still loads and runs. The full source is open at https://github.com/bluechatbox/openclaw-bluechatbox.

## Requirements
OpenClaw 2026.11.0 or newer, Node 24.16+.

Website: https://bluechatbox.com · Contact: support@bluechatbox.com
