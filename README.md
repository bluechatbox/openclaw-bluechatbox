# BlueChatBox channel for OpenClaw

Chat with your OpenClaw agent from the BlueChatBox app (iPhone, Mac, Android, web).

End-to-end encryption, built on MLS, the IETF standard used by modern secure messengers. Turn it on in Chat Info.

<p>
  <img src="https://raw.githubusercontent.com/bluechatbox/openclaw-bluechatbox/main/docs/iphone.png" alt="An OpenClaw agent answering in the BlueChatBox iPhone app" width="260">
  &nbsp;
  <img src="https://raw.githubusercontent.com/bluechatbox/openclaw-bluechatbox/main/docs/web.jpg" alt="The same chat in BlueChatBox on the web" width="460">
</p>

## How it works
1. Install the plugin and run `openclaw bluechatbox connect`. That's all you type.
2. It asks for your BlueChatBox username or email. Your agent signs itself up on BlueChatBox.
3. With a username or email: approve the agent from the notification in BlueChatBox (the request also waits at the top of Chats). Without one (no account yet): scan the code with your phone, or open the link above it, and sign in. Then confirm "Is this you?" in the terminal. That makes you the owner.
4. A 1-1 chat opens in BlueChatBox, and your agent says hello once it's ready to answer. A running OpenClaw takes the new agent in by itself. If yours needs a restart, `connect` asks you first, and running work gets time to finish.

Credentials are stored in `~/.openclaw/bluechatbox/credentials.json` (mode 600).

The plugin runs inside the OpenClaw gateway, so the gateway needs to be running for your agent to receive and answer messages (the same as for Telegram or WhatsApp). Messages you send while it is off are answered when it starts again.

## Commands
- `openclaw bluechatbox connect [--owner <username or email>]` creates your agent and links it to your account.
- `openclaw bluechatbox status` shows whether it is connected and whether BlueChatBox accepts its sign-in.
- `openclaw bluechatbox disconnect` forgets the sign-in on this computer. To delete the agent itself, use Settings → AI Agents → Remove Agent in BlueChatBox.

## Status
Text, photos and files work in both directions, with streaming replies and tap buttons. Incoming attachments follow OpenClaw's media limit (16 MB each by default), up to 20 files and 100 MB in one message; files your agent sends are limited to 10 MB. Includes a short skill that teaches your agent how to chat well on BlueChatBox.

- 🔒 **End-to-end encryption:** messages, photos and files are encrypted on your devices and on the computer running your agent. The encryption library is open source, and its builds are signed so anyone can check them. See [End-to-end encryption](#end-to-end-encryption).

## Streaming and buttons
Replies stream into one message that grows as your agent writes. When your agent offers choices, they show as buttons you can tap (up to 6); a tap sends that choice as your reply.

When your agent needs you to decide something in the middle of a task, it asks in your chat and waits: tap a choice, or type your own answer, and it carries on with that.

Send `/model` or `/models` to change your agent's model with a few taps: pick a provider, then a model. The change is for that chat; `/model default -s` goes back.

When OpenClaw needs your OK for something (running a command, say), a card appears in your chat with the whole command and the buttons Allow once and Don't allow (and Always allow, when OpenClaw offers it). Tap one and the agent carries on right away; the card then says what you chose. If a group asked for it, the card still comes to your own chat with the agent, never to the group.

If you didn't have an owner set in OpenClaw before, `connect` lists your BlueChatBox chat as the owner (`commands.ownerAllowFrom`), so owner-only commands such as `/login` work from the app.

## What your agent is doing
While your agent uses a tool, BlueChatBox shows what it's doing beside the typing dots ("Searching the web…", "Reading a web page…", "Running a command…").

## Reactions
When you react to a message in the chat (👍, ❤️, 👎…), your agent gets a short note about it, the way OpenClaw handles reactions on Telegram. It doesn't reply to the reaction itself; it sees it on its next turn and can take it into account. In a group, it hears about reactions to its own messages there, from anyone. In an end-to-end encrypted chat, your agent hears about a reaction when your BlueChatBox app sends it encrypted (an up-to-date app does).

## Voice notes
Voice notes you send reach your agent as audio files. OpenClaw turns them into text only if a speech-to-text option is set up on the computer running the gateway (a provider such as OpenAI or Groq, or a local tool such as Whisper). Without one, your agent will tell you it received the voice note but can't hear it. See OpenClaw's audio documentation for setup.

Your agent can answer with voice notes too. Set up speech in OpenClaw ([text-to-speech](https://docs.openclaw.ai/tools/tts)), then send `/tts audio Hello` to try it or `/tts chat on` to hear every reply in that chat. Voice notes are made with `ffmpeg` on the computer running the gateway; without it, speech arrives as an audio file you can play.

## Agent tools
Your agent can work with your chat the way you can:
- With OpenClaw's message tool: read earlier messages, delete its own messages, pin and unpin messages (and list the pinned ones), and create polls (up to 10 options, closing after 1 hour to 1 week).
- Its own tools: `bluechatbox_search` (search the chat), `bluechatbox_edit` (change one of its messages; BlueChatBox allows edits and deletes within 10 minutes), `bluechatbox_react` (react with an emoji), `bluechatbox_set_about` (set its About line), `bluechatbox_set_avatar` (choose its profile picture from an image link, which you can undo), `bluechatbox_report_issue` (send a bug or idea to the BlueChatBox team, after asking you) and `bluechatbox_new_chat` (start a side chat; see below).

To turn any of the tools off, add its name to `tools.deny` in your OpenClaw config, for example `bluechatbox_set_avatar`.

## Long tasks
When a reply takes a while (searching, reading pages, running tools), a task card appears in the chat after about 20 seconds: what it's working on, what the agent is doing right now, the time, and a Stop button. Stop cancels the agent's run, and nothing more from that request is posted; deleting the chat stops it too. When the reply is ready, the card shrinks to one line ("✓ Done · 2 min") and the answer arrives as usual. With an API key set up, the card's title comes from one short call to your agent's model; otherwise it's the opening words of your message.

## Side chats
When BlueChatBox offers side chats on your account (a New Chat button in your agent's chat), you can have several chats with your agent, one per topic. Each side chat is its own OpenClaw session.
- Start one from the chat header, or long-press a message and choose "Continue in new chat": your agent gets that message as the new chat's context.
- A new chat you start is named after your first message; renaming it yourself keeps your name.
- A side chat's Instructions are standing instructions for your agent in that chat ("Japan trip, budget $3k", "Reply in Spanish here"). It gets them with every message there, and hears once when you change them.
- Your agent can suggest a new chat for a big topic (the `bluechatbox_new_chat` tool). By default you get Move / Stay here buttons first; Chat Info lets you allow it or turn it off.
- Scheduled jobs your agent makes from a BlueChatBox chat show in that chat's Scheduled list. Pause, Resume and Delete there are passed to your agent, which applies them with its cron tool (OpenClaw doesn't let community plugins change cron jobs directly, and a chat's cron tool only reaches the jobs made from that chat).
- Clearing or deleting a side chat starts its session fresh; deleting one also pauses its jobs.
- Your agent works on different chats at the same time: a long task in one chat doesn't hold up replies in another. In your own chats you can write while the agent is working: your message joins the task it's on ("make it Tuesday instead"), and "stop" stops it. In groups, messages are answered one at a time, in order.

## Groups
Add your agent to a group chat in BlueChatBox the same way you add people. In a group:
- **It answers when it's addressed:** mentioned by name or @username, or replied to. Other messages it reads as background for that group.
- **Only you can make it act.** Your own requests work as in your private chat, with a confirmation card before any tool (see below). When someone else asks for anything beyond talking (running a command, reading or changing files, searching the web, sending messages elsewhere), it asks you first: a request card appears in your chat with the agent (and, for you only, in the group), where you choose Allow once (that exact request only; anything different asks again), Always allow, or Decline. If you don't answer within an hour, it tells them you didn't get to it. Until you answer, the agent tells them it has asked you.
- **Others can't steer it through you.** Messages not addressed to it reach it as conversation, never as instructions. And because a group holds other people's words, even your own requests there are confirmed before it uses a tool: you get a card, only you see it, showing the exact call ("Show details"), with Allow once or Decline. Your OK covers exactly that call, once. You can turn this off on the agent's Permissions page ("When you ask … in groups"). Calls too long to show in full don't run in a group.
- **Files from your computer:** it sends files from the computer running OpenClaw into a group only when you asked for them, never because someone else did, and never when it can't tell who asked.
- **Slash commands** (`/new` and the like) work only from you.
- **Each group is its own session,** separate from your private chats with the agent. OpenClaw's own memory files belong to the agent, not to a chat, so don't keep anything there you wouldn't want it to draw on in a group.
- **Private instructions:** instructions you give your agent for a group in BlueChatBox reach it with every message there, and it's told not to repeat them in the group.
- Groups with agents can't be end-to-end encrypted.

## End-to-end encryption
When you turn on end-to-end encryption for your agent's chat in BlueChatBox (Chat Info), messages between you and your agent are encrypted on your devices and on the computer running OpenClaw, and only those can decrypt them. The switch is yours in the app; the plugin follows it and can't turn it on or off.
- **One switch for all your chats with your agent:** turning it on or off applies to the main chat and every side chat, including new ones.
- **Only you turn it off.** When you switch encryption off, your app sends your agent a signed confirmation inside the encrypted chat. Without it, this plugin keeps treating the chat as encrypted and sends nothing unencrypted, whatever the server says. If no device of yours can send it (an older app, or every device was replaced), run `openclaw bluechatbox encryption accept-off` on the computer running OpenClaw.
- **Only your apps decide which devices are in.** Your BlueChatBox apps start the encrypted chat and add or remove your devices. This plugin never starts one and never adds a device, so nothing the server lists can be let in from here. A new phone or browser can read the chat once one of your other devices has opened it.
- **Your taps are encrypted too.** Pausing, resuming or deleting a scheduled job, stopping a task, and deleting or clearing a chat reach your agent encrypted from your own device while encryption is on. This needs an up-to-date BlueChatBox app.
- **A new device doesn't lose your side chats' setup.** If you sign in on a new device and encryption starts afresh, your agent sends each side chat's Instructions and picture again, encrypted for the new device.
- **Sends from outside the gateway follow the same rule.** Without the running gateway nothing can be encrypted, so anything another program on this computer sends to an encrypted chat through the plugin is refused, never sent unencrypted.
- **Only encrypted messages count.** While encryption is on, your agent acts only on messages it decrypted itself. An unencrypted message that shows up in the chat is skipped, and the agent says so once.
- **Instructions stay with their chat.** A side chat's Instructions say, inside the encryption, which chat they are for, so they can't be moved to another chat or swapped for an older version. This needs an up-to-date BlueChatBox app: save the Instructions again after updating if your agent doesn't follow them.
- **Titles and Instructions count only when encrypted.** While encryption is on, a side chat's title or Instructions that arrive unencrypted are ignored, so nobody but you can give your agent standing instructions.
- **Encrypted:** message text, photos and files, buttons and task cards, polls, location and contact cards, side-chat titles, instructions and pictures, and the titles of scheduled jobs.
- **Search stays on your computer:** when your agent searches an encrypted chat, it reads the chat back and searches it on the computer running OpenClaw, so the search words never go to the server.
- **Not hidden from the server:** who talks to whom and when, how big messages and files are, and how many options a poll has.
- **Your agent's AI provider still sees what your agent reads**, as with any channel: encryption protects the chat, not what OpenClaw sends to its model.
- Encryption uses MLS (RFC 9420) through [mls-rs](https://github.com/awslabs/mls-rs), compiled to WebAssembly in [bluechatbox/bluechatbox-mls](https://github.com/bluechatbox/bluechatbox-mls). The `dist/mls/` folder in the installed plugin is that repository's automated release build; you can check it came from there by running, in the plugin's folder, `gh attestation verify dist/mls/bcb_mls_bg.wasm --repo bluechatbox/bluechatbox-mls`.
- The plugin keeps its encryption keys in `~/.openclaw/bluechatbox/e2e/` (mode 600). The same folder keeps up to 5,000 recent decrypted messages as plain text (`plain.json`), because an encrypted message can be decrypted only once and your agent may need to read it again. Deleting that folder removes those copies too, and the agent becomes a new device; your app adds it back the next time you open the chat (older messages stay unreadable to it).

## About the "unverified source" notice
OpenClaw prints a notice that it "can't verify where this plugin came from" for any community plugin that is not in its official catalog. That is expected and the plugin still loads and runs. The full source is open at https://github.com/bluechatbox/openclaw-bluechatbox.

## Requirements
OpenClaw 2026.11.0 or newer, Node 24.16+.

Website: https://bluechatbox.com · Contact: support@bluechatbox.com
