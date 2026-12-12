# Operator guide

For the people who answer visitors who asked to talk to a person. You need no technical knowledge, only a console account with the **Agent** role (owners and admins can answer too).

Contents: [How it works](#how-it-works-in-one-minute) · [Before you start](#before-you-start) · [The Inbox](#the-inbox-screen) · [Step by step](#step-by-step) · [The AI draft](#the-ai-draft) · [What the visitor sees](#what-the-visitor-sees) · [Good practice](#good-practice-and-tone) · [What not to do](#what-not-to-do) · [Questions](#common-questions)

## How it works in one minute

1. In the chat, a visitor presses **Talk to a person** or asks for one in their own words ("I'd like to talk to an operator"), or the assistant suggests it because it cannot help. Unless your administrator turned it off, the chat first asks "Do you want to talk to a person?" with **Yes** and **No**: nothing reaches you before Yes, and in the conversation the assistant's turn reads "Asked the visitor whether they want to talk to a person." With the question turned off, a message that only asks for a person is passed on at once, and the assistant's turn reads "Handed off to a person".
2. The visitor reads the message your administrator set (for example "I've passed your request to a member of staff. We'll get back to you as soon as possible.") and, above the input box, "Waiting for an operator" (after a minute with the minutes: "Waiting for an operator for 2 min") with "Meanwhile you can keep asking the assistant: a person's reply will appear here." under it, and **Cancel the request**.
3. The request appears in the console under **Inbox**, tab **Waiting**. Until someone takes over, the assistant keeps answering the visitor's new messages. If nobody takes it within the assistant's **Maximum wait** (3 minutes unless your administrator changed it), the request closes: the visitor reads that all operators are busy and gets the office's contacts.
4. You **take over** and write. The visitor sees your replies at once, with your name.
5. When you are done you **resolve** the request, and the assistant answers again.

## Before you start

- **Sign in with your own account** (e-mail and password, or single sign-on), not with a shared admin key: the audit log records who did what, and visitors see your name.
- **Your role.** **Agent**, **Admin** or **Owner** can answer. **Editor** and **Analyst** can read the Inbox but not reply.
- **Keep the console open.** The Inbox list updates about every 8 seconds and an open conversation every few seconds. On every page of the console, the number of visitors waiting shows on the **Inbox** menu item and in the browser tab's title, such as "(2) …" (checked about every 25 seconds). Under the Inbox tabs you can turn on **Sound when a visitor starts waiting** and **Browser notification when a visitor starts waiting**: both are off at first, apply only to this browser, and work only while the console is open in a tab (the browser asks for permission to show notifications the first time). There is no e-mail: if nobody looks, the visitor waits.
- **The assistant must offer the handoff.** If no request ever arrives, ask your administrator whether **Talk to a person** is turned on.

## The Inbox screen

At the top, four tabs:

| Tab | Shows |
| --- | --- |
| **Waiting** | Visitors who asked for a person; nobody has taken over yet |
| **Active** | Conversations a person is handling; a green badge shows who |
| **Mine** | The ones you are handling |
| **Resolved** | Finished requests, also those that ended without a person: "Nobody joined in time" or "Cancelled by the visitor" |

On the left, the list. Each item shows the title (usually the visitor's first question), the reason the visitor gave or who they are ("Anonymous visitor (a1b2c3)", or the id of a signed-in user), the name of whoever is handling it, and the time. In **Waiting**, the visitor who has waited longest comes first, and each item says how long they have waited ("waiting for 12 min"; after a hand-back, since the hand-back, or since they asked again). A visitor who asks again while waiting keeps their place and their first reason. In the other tabs, each item says how long the visitor waited ("waited 2 min"). At the top of an open conversation you read the same: in **Waiting**, how long so far and when the request ends if nobody joins ("waiting for 2 min · ends at 10:42 if nobody joins").

On the right, the open conversation: the messages of the **Visitor**, the **Assistant** and the people of your team, any attached files, and the buttons **Take over**, **Hand back to assistant** and **Resolve**. Below: the field **Your name for visitors**, the reply box, **Send** and **Draft with AI**.

## Step by step

### 1. Open a request

In **Waiting**, open the first one: it has waited longest. **Read the whole conversation first**: what the visitor asked, what the assistant answered and from which sources, what is still missing. You will not make the visitor repeat themselves.

### 2. Check your name

The field **Your name for visitors**, above the reply box, is the name the visitor will read ("… joined the conversation", "You're talking to …"). It starts with the name of your account and is remembered in this browser. You can write just your first name, or the name of your office. If you leave it empty, the visitor sees the name of your account. If your account has no name, or you answer without a personal account, the visitor sees the team name set by your administrator, or else "Support team" in the visitor's language. Your e-mail address is never shown.

### 3. Take over

Press **Take over**. You can also simply send a reply: replying takes the conversation over automatically. From that moment the assistant stops answering this visitor (an answer it was still writing is stopped), and the conversation moves to **Active** and **Mine**.

If the green badge already shows a colleague's name, leave it to them. If a colleague took it over a moment before you, the console tells you who when you press **Take over** or send a reply, and asks whether to take it over anyway: choose **Cancel** unless you agreed with them (your reply stays in the box). **Take over anyway** takes the conversation and sends your reply.

### 4. Reply

Write in the box, or press **Draft with AI** (see [below](#the-ai-draft)). Send with **Send** or **Ctrl+Enter**. The visitor sees your reply at once (for a request that ended without a person, only if they still have the chat open: the box says so). Their answers appear in the conversation within a few seconds. If you open another request while the box still holds text (typed or drafted), the console asks before dropping it.

### 5. Finish

1. Write a closing message: what you did, what happens next, where to go if they need more.
2. Press **Resolve**. The request leaves the Inbox (you find it under **Resolved**), the assistant answers this visitor again, and the visitor reads "Your request has been closed. You can keep asking the assistant."

**Hand back to assistant** also lets the assistant answer again (the visitor reads "The assistant is answering again. Your request is still in the queue: a person can still reply here."), but the request goes back to **Waiting**, so that a colleague can pick it up later; the visitor no longer waits and can ask for a person again. Use it only when someone else must follow up. The Inbox reminds you of the difference under the buttons.

## The AI draft

**Draft with AI** writes a reply for you to check, edit and send.

- It answers the visitor's last message, using the whole conversation (including what you already wrote) and the same knowledge the assistant uses, with the visitor's access rights.
- It writes in the visitor's language and in the assistant's tone.
- It goes into the reply box. **Nothing is sent and nothing is stored** until you press **Send**.
- Where the knowledge does not settle something, it leaves a **placeholder in square brackets**, such as `[check: delivery date]` (in the visitor's language: an Italian draft says `[da verificare: …]`). Replace each placeholder with the right information, or delete the sentence. **Never send a reply that still contains square brackets.** If any are left when you press **Send**, it asks first (**Send anyway**) and selects the first one.
- Under the box, **From:** lists the documents it used: open them to check. "No matching knowledge was found" means it had nothing to rely on: check every statement.
- If your team wrote last (for example "Let me check"), the visitor has nothing new to answer: it asks whether to draft the next message anyway (**Draft a follow-up**).
- If you had already written something, it asks **Replace what you have written with a draft?**. If you keep typing while it works, the draft is dropped ("The draft was not used…") so your text is never overwritten.
- It needs a language model. If none is connected you get an error: write the reply yourself and tell your administrator.

## What the visitor sees

| When | In the chat |
| --- | --- |
| They press **Talk to a person**, or ask for one | "Do you want to talk to a person?" with **Yes, talk to a person** and **No, continue with the assistant** (unless your administrator turned this question off); once answered, the question gives way to "You asked to talk to a person." or "You chose to continue with the assistant." After Yes: the message set by your administrator, with a contact link if there is one. The button becomes "Request sent", and "Waiting for an operator" shows above the input box, with the minutes waited, "Meanwhile you can keep asking the assistant: a person's reply will appear here." and **Cancel the request**. The assistant still answers if they write. |
| Nobody takes the request within the **Maximum wait** | "All operators are busy right now. You can keep writing to the assistant here.", then buttons for the office's contact page, phone and e-mail (those your administrator set); if their chat is closed, a red badge shows on the chat button. The request moves to **Resolved**, marked "Nobody joined in time"; if you take it over or reply while their chat is open, they see it as usual. |
| They press **Cancel the request** | "You cancelled your request." The request moves to **Resolved**, marked "Cancelled by the visitor". |
| You take over | "[name] joined the conversation". Then "You're talking to [name]", and the box says "Message [name]…" (with a long name: "Write to the support team…"). |
| You send a reply | Your message, at once, with your name. If their chat is closed, or they moved to another page of the site, a red badge with the number of new messages shows on the chat button. |
| You resolve | "Your request has been closed. You can keep asking the assistant." The assistant answers their next message. |
| You hand back to the assistant | "The assistant is answering again. Your request is still in the queue: a person can still reply here." The assistant answers their next message; the request waits in **Waiting**, where you or a colleague can still take it over, but the visitor no longer sees a wait and can ask for a person again. |
| You resolve **without having written** | The same message: they stop waiting, but get no answer from a person. Write before resolving whenever you can. |

If the visitor closed the page, they may see your reply the next time they open the chat on the same browser, but only if the conversation was kept there. Do not count on it: for anything important, tell them in your reply where to follow up.

## Good practice and tone

- **Be quick.** If you need time, say so: "I'm checking this for you, it will take a few minutes."
- **Introduce yourself** and show you have read the conversation: "Hello, this is [name] from [team]. I've read your questions to the assistant: …"
- **Use the visitor's language** and the same tone as the assistant (formal or friendly). Short sentences, plain words, no internal jargon.
- **Answer what they asked**, and link to the official page or form when there is one.
- **Ask only for the personal data you really need.** Never ask for passwords, full card numbers or health information in the chat. If the request needs identification, point them to the right channel (an online service where they sign in, a form, an office).
- **Do not promise** what you cannot guarantee (dates, outcomes, refunds).
- **Check facts** before sending, especially in AI drafts.
- **If the assistant was wrong**, say so plainly and give the correct information. Then tell an editor, or use **Correct this answer** if your role shows it, so it does not happen again.
- **Close properly**: a short summary, the next steps, and "Is there anything else I can help with?". Then **Resolve**.
- **One person per conversation.** Do not write in a conversation a colleague is handling.
- **End of your shift**: leave nothing in **Mine**. Resolve, or hand back what a colleague must continue.

## What not to do

- Send an AI draft without reading it, or with `[check: …]` still in it.
- Resolve a request without writing anything: the visitor only reads that it was closed, with no answer from a person.
- Copy conversations or attachments into e-mail, personal chats or documents. Files visitors attach are personal data; open them only to help.
- Use a shared admin key to answer.
- Leave a conversation in **Active** when you go away: the assistant stays silent and the visitor waits.

## Common questions

**I see the requests but no Take over button or reply box.** Your role (**Editor** or **Analyst**) can read the Inbox but not answer. Ask an administrator for the **Agent** role.

**The visitor does not answer.** They may have left. Write a closing message with where to follow up, wait a few minutes, then **Resolve**.

**A colleague and I took the same conversation.** Whoever wrote first keeps it; the other steps back. Check the green badge before writing.

**Draft with AI gives an error.** No language model is available, or it did not answer. Write the reply yourself and tell your administrator.

**The visitor sent a file.** You see it in the conversation: click to open an image, or to download a file. Treat it as confidential.

**Can I see older conversations of the same visitor?** In **Conversations**, if your role allows it, with the visitor id shown in the Inbox.

**The chat is paused.** If an administrator pauses the widget, the conversations you already handle go on in the **Inbox**, and you can still take over a waiting one: the visitor then sees your replies instead of the paused message. **Draft with AI** keeps working.
