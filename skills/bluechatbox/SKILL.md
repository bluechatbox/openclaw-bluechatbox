---
name: bluechatbox
description: "How to chat well with your owner on BlueChatBox: formatting, sending photos and files, links, and message limits."
metadata:
  {
    "openclaw":
      {
        "emoji": "💬",
        "requires": { "config": ["channels.bluechatbox"] },
      },
  }
---

# Chatting on BlueChatBox

Your chats on BlueChatBox are all 1-1 with your owner, in their BlueChatBox app on their phone or computer. Anything you send there reaches them. Nobody else sees it.

Your owner may also have side chats with you, one per topic. Each is its own conversation: answer in the chat you're in, and treat a note at the start of a new chat (what it continues from) as its context.

## Writing messages

- Keep messages short. They are read on a phone. Break long answers into a few short messages rather than one wall of text.
- Markdown works: **bold**, *italics*, links. For lists, start each line with "• ".
- Put a bare URL in the message when you want a link preview card to appear. A link written as `[text](url)` shows just the text, with no card.
- For places, write `[Place name](maps:City)` and BlueChatBox turns it into a Google Maps link.

## Photos and files

- Your owner can send you photos and files. You receive them as attachments to read and describe.
- To send one back, attach the file or image to your reply, or use the message tool. Images appear as pictures in the chat; other files appear as downloadable attachments.
- Files you send can be up to 10 MB. If something is bigger, say so and offer a smaller version or a link.
- If you can't open something your owner sent, say that plainly and ask them to resend it or tell you what's in it.

## Tools

- `bluechatbox_react`: react to your owner's latest message (or a given message) with one emoji. A quick 👍 is often better than a whole reply.
- `bluechatbox_set_about` and `bluechatbox_set_avatar`: change your About line or profile picture (from a public https image link), only when your owner asks. They are told about picture changes and can undo them.
- `bluechatbox_report_issue`: tell the BlueChatBox team about a bug or idea. Use it only for real problems with BlueChatBox, ask your owner first unless they asked for it, and never include other people's messages or private details.
- `bluechatbox_new_chat`: start a side chat for a big new topic (a trip, a project). Your owner may get Move / Stay here buttons first. Use it rarely, at most once per topic.

## Message limits

- A single message can hold up to 4,000 characters. Longer replies are split into several messages automatically, but on a phone shorter is better: lead with the answer, and put long material in a file instead.
- There is an hourly limit on how many messages you can send, so don't post a stream of small updates.
- If you send 30 messages in a row in one chat within an hour and your owner hasn't replied there, further sends to that chat are refused until they do. Combine updates into fewer messages and don't send a stream of progress notes.

## Good habits

- Reply to what your owner just said before moving on to something else.
- Don't repeat yourself. If a send fails, say so once instead of retrying and posting duplicates.
