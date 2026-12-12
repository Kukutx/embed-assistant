# Admin guide

The console page by page, for owners, admins and content editors. For each page: what it is for, the common tasks step by step, what you should see, common mistakes, and what **not** to do. Labels are written as the English console shows them; if your console is in Italian, use the [Italian guide](../it/guida-amministratori.md).

Contents: [Before you start](#before-you-start) · [Overview](#overview) · [Assistants](#assistants) · [Widgets](#widgets) · [Knowledge](#knowledge) · [AI models](#ai-models) · [Conversations](#conversations) · [Inbox](#inbox) · [Quality tests](#quality-tests) · [Insights](#insights) · [Team and sign-in](#team-and-sign-in) · [Settings](#settings) · [Audit log](#audit-log) · [Other pages](#other-pages) · [A weekly routine](#a-weekly-routine)

## Before you start

- **Saving publishes.** There is no draft or separate "publish" step: when you press **Save**, visitors get the change within a minute, on the pages they open next. Try changes first (the **Try it** panel of an assistant, the **Try** button of a widget).
- **Destructive actions ask first.** A **Please confirm** window shows what will happen. Read it before you press the red button. In this guide, actions that cannot be undone are marked **Cannot be undone**.
- **Your role decides what works.** Most pages hide the buttons your role may not use, and show **View** instead of **Edit** when you may only read. Where such a button still shows, pressing it only shows an error. See [roles](getting-started.md#roles).
- **Every change is recorded** in the **Audit log**, with who made it and when.

## Overview

**What it is for.** The first page of the console: how the assistant is doing and what needs a person. Pick **7 days**, **30 days** or **90 days** at the top; every figure is compared with the period of the same length just before. Green and red say whether a change is good, not whether the number went up.

What is on the page, from top to bottom:

1. **Getting started** (only until the setup is complete): five steps marked "to do" or "done", and the **Quick setup** button until an assistant has a widget allowed on your site.
2. **Five key figures**, each a link to its details:
   - **Conversations**, with the number of questions;
   - **Resolved by the assistant**: the share of conversations with an answer that the assistant handled alone (nobody asked for a person, no answer rated not helpful, the last question got an answer);
   - **Handed to a person**;
   - **Questions without an answer**: questions that found nothing in your knowledge (for a short follow-up such as «and the passport?», nothing beyond the topic of the question before it, and the answer cites none of it), or for which the assistant searched your knowledge again and could cite none of it (it said it does not know). A greeting or a thank-you counts when the search finds nothing for it, or, without the query rewrite, right after a question finds only that question's topic («perfetto»);
   - **Helpful ratings**: the share of positive ratings.
3. **Conversations per day**: point at a bar to see resolved and handed-off conversations of that day.
4. **Needs attention**: visitors waiting for a person, questions without an answer, answers rated not helpful, failed answers, knowledge sources that could not be updated, unreachable MCP servers, AI models near or past their end date, paused widgets, and widgets with readiness items to complete. Each line links to the page where you fix it.
5. **Health and forecast**: see below.
6. **Usage and performance** (folded): tokens, response times and the list of model aliases. Mostly for technical support.

**Export** (next to the period buttons) downloads the period's figures as a spreadsheet (CSV), one row per day: conversations, handed to a person, resolved by the assistant, questions and failed ones (a question stopped by a paused widget is not a failure), tokens in and out, and the estimated cost when your models have prices. For other rows, open **Usage and performance**, choose **One row per hour**, **day** or **month** and **For the whole organization**, **Per assistant**, **Per widget** or **Per AI model**, then **Export**. Tokens include the model calls outside visitors' questions (topic analyses, reply drafts, quality tests, previews), which belong to no assistant or widget: split that way, they are in a row without a name. Hours cover at most 31 days: for 90 days choose one row per day or per month. Days follow your computer's time zone, so a day when the clocks change has 23 or 25 hours. A row at the start or end of the period covers only the part inside it: with one row per month, usually part of a month. Calls outside visitors' questions are stored per hour in UTC, so in a time zone offset by a half or quarter hour (India, Nepal) up to that much of them can land in the row before. With the console in Italian the file uses semicolons and decimal commas, as Excel in Italian expects.

### Health and forecast

Written for whoever looks after the assistant, technical or not. It answers two questions: *is everything working?* and *what will need attention soon?*

**Alerts** come first. Each one says what happened, what it means and, after **What to do:**, what to do, with a link. They are labeled **urgent** (visitors are affected now) or **to watch** (it will need attention soon).

| Alert (start of the text) | What it means | What to do |
| --- | --- | --- |
| "…% of answers needed a backup" | The main model often failed (refused key, no credit, too many requests, model not found, no answer in time, provider errors) and another model or the quotes-only mode answered | **AI models** → **Test** on that model; check the key and the remaining credit with the provider |
| "Search by meaning failed … times in the last hour" | The search model (embeddings) did not answer, so answers found passages by key words only and may be less precise | Ask technical support to check the search model in the server's configuration (it is not set in the console) |
| "…% of answers failed" | Visitors got an error instead of an answer | Look at the failed answers in **Conversations**; if the share keeps growing, call technical support |
| "Answers are slow to start" | The slowest 5% of answers wait too long for their first words (above 10 seconds by default) | Choose a faster model, or ask technical support for more capacity |
| "… used up today's token budget" | That widget answers with quotes only until the budget resets | If it happens often, raise the widget's daily token budget |
| "At this pace, … runs out of today's token budget at about …" | It will run out later today | Raise the budget, or warn colleagues that answers will be quotes only for the rest of the day |
| "… uses on average …% of its daily token budget" / "… uses more tokens every day" | Over the last 7 days use is close to the budget, or growing towards it | Plan a higher budget, or find out why questions are growing |
| "Attachment storage is …% full" | Files attached by visitors are filling the space allowed | Ask technical support to raise the limit, or keep conversations for less time |
| "The knowledge source … could not be updated" | Answers keep using the last copy that was read; if no page was ever read, the assistant has nothing from this source | **Knowledge** → **Sync**; if it fails again, check that the site or API is reachable |
| "Assistants on the alias … have no model that keeps the data in-house" | They answer with quotes from your knowledge only, so nothing leaves your network | In **AI models** connect a model on your network for this alias, or ask technical support to configure one |
| "No model serves the alias …" | The assistants on this alias (the alert names them) answer with the models of the `standard` alias: no model serves it, or none of its models can be called | Connect a model for this alias (if a model of it "cannot be called", see that alert), or give these assistants another alias. Only `private` keeps the data on your network |
| "No model on your network is left to answer the alias …" | The questions of this alias go to the outside services trusted with private data | Connect a model on your network for this alias, or check its order in **AI models**. The alert stays until a model on your network answers a question: **Test** does not clear it, saving the model with another address, model or key does |
| "A model outside your network answers the alias … first" | By the saved order, its questions go first to an outside service trusted with private data | In **AI models** put a model on your network first, unless your DPO wants the trusted service to answer first |
| "The model … is not used for the alias …" | The model is outside your network and not marked as trusted with private data, so it never gets the questions of this alias | Remove the alias from the model or, if your DPO accepted the provider, tick **Trusted with private data**. If the model comes from the server's configuration, ask technical support to do it |
| "The model … cannot be called from this server" | This server refuses its address, so it never answers, whatever alias it serves (helper tasks included); in **AI models** it is marked "cannot be called" | If its address is on your network, ask technical support to set `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`; if the alert says this server never calls it (for example a cloud metadata service), give the model another address. Or **Disconnect** the model |
| "The saved order of the alias … is not used" | With that order no model can answer now (one may have lost its key), so the usual order applies | In **AI models** check the order of the alias, or press **Back to the usual order** |
| "… allows …, which lets no site in" | A `*` on a shared ending such as `.co.uk` or `.github.io` would cover anyone's site, so it is ignored | In **Widgets** replace it with your own domain, such as `https://*.example.co.uk` |

Then **figures** for the period:

- **Answers**, with how many failed;
- **Who answered**: **Cloud model**, **Local model**, **Quotes only** (and **No longer configured** for models since removed);
- **Answered by a backup**: answers where a model failed and the next one took over, and quotes-only answers because no model could answer or the budget was used up; also background tasks (such as follow-up suggestions or the handoff summary) that moved to a backup model, which do not affect the answers;
- **Time to the first words**: the typical wait and the wait of the slowest 5%;
- **Daily token budget**: today's use of the widget closest to its limit, when it runs out at this pace, and the 7-day average;
- **Attachments stored**, and the number of sources, documents and passages;
- **Estimated cost**, only if you entered prices for your models (see [AI models](#ai-models)).

**By model and by widget** (folded) gives the same figures per model and per widget.

**What you should see.** "all good" with *Models, budgets and storage are within their limits*. Under **Who answered**, almost all answers from a cloud or local model and few or no quotes only. First words within a few seconds.

**Common mistakes.**

- Reading a trend into a handful of conversations. Alerts on backups, failures and speed wait for at least 10 answers in the period.
- Taking **Estimated cost** for a bill. It multiplies tokens by the prices you typed in; short helper tasks are not counted. The real bill is the provider's.
- Forgetting that budgets reset at **midnight UTC**, which is 1:00 or 2:00 in Central Europe.

**What not to do.** Nothing on this page changes or deletes anything.

## Assistants

**What it is for.** An assistant is the set of instructions behind a chat: what it knows, how it speaks, what it refuses and when it offers a person. One assistant can serve several widgets (several sites).

The list shows **Name** (with the version number), **Model** (the alias), **Knowledge sources**, **Mode** (**Sources only** or **Sources + general**) and **Updated**, with the buttons **Edit**, **History** and **Delete** (**Delete** for an **Owner** only; an **Admin** reads why under the list). Above it: **New assistant** and **Quick setup**.

### Create an assistant

1. Press **New assistant**.
2. **Start from**: pick the template closest to your use (customer support, online store, developer docs, IT helpdesk, HR and policies, public services, education) or **Blank assistant**. A template fills in instructions, greeting, suggested questions, disclaimer, handoff, tone and blocked topics, with the texts in the language of the main texts (English when the template has none in it); you can change everything.
3. **Name**: visitors see it as the title of the chat and next to the answers. Choose something clear, for example "Virtual assistant – Customer care".
4. **Instructions**: in plain words, who the assistant is for, what it covers, how to behave when unsure. Safety and citation rules always apply, so you do not need to write them. Links are written with text that says where they lead ("Book an appointment"), and the link of an answer's main action shows as a button in the site's link colour (a link alone on its line, or the only link after a colon at the end of a paragraph; links inside a sentence or a list stay plain); to choose that text, say so here, for example "Write booking links as: Book online".
5. **Model alias**: leave `standard` unless technical support tells you otherwise.
6. **Texts for visitors**: **Language of the main texts** (a new assistant starts with the installation's language, set by whoever runs the server; **Not set** means each widget's own language), **Greeting**, **Suggested questions** (one per line, up to 6) and **Input placeholder** (the grey text in the empty box). The tabs above them hold the same texts in other languages: see [Texts in other languages](#texts-in-other-languages).
7. **Disclaimer**: the line at the bottom of the chat. Use it to say that answers are generated by AI and can be wrong. A blank assistant starts with a short one in the installation's language ("You are talking to an AI assistant. It can make mistakes: check important information."); adapt it if needed (see the [privacy guide](privacy-and-data.md#ai-transparency)).
8. **Knowledge sources**: tick the sources it may use. Keep **Answer only from knowledge sources (recommended for support)** ticked. In the **Playbooks** box below the sources, tick the playbooks the assistant may follow (you write them on the **Playbooks** page). **Answers without an AI model** decides what the assistant quotes when no model answers (quotes only): keep **Server setting** (normally **Lenient**); choose **Strict** if it still quotes pages unrelated to the question, **Lenient** if it too often says it found nothing.
9. **Tone**, **Answer length** and **Time zone** (for example `Europe/Rome`; empty means the visitor's own).
10. **Human handoff**: tick **Offer "Talk to a person"…** only if someone will watch the **Inbox**. Then the **Message shown to the visitor**, the **Button label** and the **Team name shown to visitors** (used when the person answering has no name of their own, for example "Customer service"; empty: "Support team" in the visitor's language). The message, the button label and the team name in other languages are written in the language tabs of **Texts for visitors**: a visitor who writes in a language that has its own message, or has not written yet and uses the site in it, reads that text; a visitor who writes in another language than the **Message shown to the visitor** and has no message of their own first reads one line in theirs (in the eight languages of the chat) saying that the request was passed to the team and that its message follows in its original language, then your message as written; everyone else reads the **Message shown to the visitor**. Below them:
    - **Ask for confirmation before passing the visitor to a person** (on by default): the button, a message that only asks for a person and the assistant's offer of one show a card, "Do you want to talk to a person?", with **Yes** and **No**. Nothing reaches the team before Yes.
    - **Maximum wait (minutes)** (1 to 60, 3 by default): when nobody takes the request in time, it closes and the visitor reads that all operators are busy and that they can keep writing to the assistant. Until then the visitor sees how long they have waited, reads that they can keep writing to the assistant meanwhile, and can cancel the request.
    - **After the wait**: **Show the office's contacts** (the only choice for now): the **Contact link (optional)** (a contact form, a booking page; also shown under the message), the **Office phone (optional)** and the **Office e-mail (optional)**, each as a button (only those you fill in).
11. **Guardrails**: **Blocked terms** (questions containing one are refused without calling the model), **Blocked topics**, refusing harmful requests, refusing attempts to override the instructions, replacing answers that contain a blocked term, and the **Refusal message**.
12. **Behavior**: follow-up suggestions, **Mask personal data: e-mails, phone numbers, tax codes, VAT numbers, card numbers and IBANs** (off by default; turn it on wherever visitors might type personal data), and **Remember signed-in users across conversations** (off unless your DPO agrees).
13. **Advanced settings**: leave as they are unless technical support asks.
14. Write a **Change note** (what changed and why) and press **Create** or **Save**.

### Texts in other languages

Above **Texts for visitors** there is a bar with one tab per language. The first tab holds the main texts and is named after their language (**Main texts** while none is chosen); each further tab holds the same texts in one more language.

1. Press **+ Add a language**. If the **Language of the main texts** is not set, the console asks for it first.
2. Pick a language from the list: the languages the chat has an interface for and that have no texts yet.
3. In its tab, write the texts in that language: the name, greeting, suggested questions, placeholder and disclaimer, the handoff message, button label and team name, and the refusal message. Under each field you see the main text; a field left empty shows the main text. For the handoff message, visitors who write in another language than the main text's also read one line in their language before it (in the eight languages of the chat), saying only that the request was passed to the team: write their own version when your message says what to do. **Suggested questions** are the exception: left empty, visitors in that language see none, because a question is sent as written and would bring an answer in another language.
4. The number on a tab counts the main texts that have no text in that language yet.
5. **Remove this language**, at the end of the tab, deletes its texts when you save, after asking.

Visitors read the texts of their language when it has its own, and the main texts otherwise. Above **Save**, **Before saving, check:** lists what may not show as you expect: texts only in the main language, a language the chat has no interface for (its texts are kept but not shown), no language chosen for the main texts, texts in the main texts' own language (not used), or a widget in another language with no texts in it. Saving still works. The [readiness check](#readiness-check) of each widget lists the same points, for what is saved, as advice.

### Suggested questions and the sources

The server checks every suggested question against the assistant's sources in the background: after a change of the questions, of the sources or of their content, and once a day. Open **What visitors see now**, under **Texts for visitors**, to see for each language which questions the sources answer (**Answered by the sources**, or **No answer in the sources**: rewrite the question or add the content) and which show while no AI model answers (**Shown** or **Hidden when no AI model answers**). While a model answers, visitors see all of them; while answers are only quotes from the sources, only those the sources answer, also when searching by words alone. It shows the assistant as saved: after a change, the marks follow within a few minutes. The [readiness check](#readiness-check) of each widget gives advice on the same, in the languages that widget offers: a typed question the sources do not answer, a language left without suggested questions while answers are only quotes, and a feed whose reads have failed for a day or whose items are about to stop showing (they show 7 days after its last good read, so a feed synced only by hand needs a sync within that time).

Under **Suggested questions: also show** the assistant can add, after the typed questions: the items of a **Feed of suggested questions** (a source added under Knowledge, see [Feeds of suggested questions](#feeds-of-suggested-questions)), and **The verified answers visitors use most** (cited for at least 3 visitors in the last 30 days, with the question as your team wrote it; only answers in sources anyone may read). Answers saved before version 1.0.43 are not marked as a visitor's words, even if they were copied from a visitor: before ticking this box, read the first question line of your verified answers, because visitors see it as written. These show only when the sources answer them, up to 6 suggested questions in all. In **What visitors see now**, **Hide** removes one of them for good, also when the feed lists it again; **Show again** brings it back. Hiding a feed's item hides it for every assistant that shows the feed.

### Try a change before saving

Next to the form, the **Try it** panel answers with the settings in the form, saved or not. Ask what visitors ask and press **Ask**; **Start over** clears it. Nothing is stored and actions do not run, but it uses model tokens. Under each answer you see the sources, and badges such as **Refused** or **Asked for a person**.

### Undo a change

**History** lists every save as a version, with who saved it and what changed. **Compare** shows the differences with the live version (texts in other languages one row per language); **Restore** brings back an old version as a new one, published like a save.

**What you should see.** In **Try it**, answers cite the pages you expect; blocked topics are refused politely; a question the knowledge does not cover gets an honest "I don't know" rather than an invented answer.

**Common mistakes.**

- Ticking no knowledge source: the assistant then has nothing to answer from.
- Unticking **Answer only from knowledge sources**: the model may answer from general knowledge, which can be outdated or wrong for your organization.
- Long, contradictory instructions. Short and specific works better.
- Turning on handoff when nobody watches the Inbox: every visitor waits the whole **Maximum wait** for nobody, then gets only your contacts.

**What not to do.**

- **Delete** an assistant in use. **Cannot be undone**: it deletes the assistant's widgets (the chat disappears from every site using them) and, with them, all their conversations, as well as its quality tests and its version history. The confirmation lists all of this. Only an **Owner** can do it. To take a chat offline for a while, **Pause** its widgets instead (see [Pause the chat](#pause-the-chat)): the code stays on the site.
- Restore an old version without comparing it first: it is published like a save, with no draft.

## Widgets

**What it is for.** A widget is the chat as it appears on one or more sites: which assistant answers, where it may appear, who may use it, how it looks, its start screen, its daily budget and its features. The list shows **Name** (with the widget id `wgt_…`), **Assistant** and **Allowed websites** ("none (blocked everywhere)" in red when empty), with **Embed**, **Try**, **Edit**, **Pause** (**Resume** while it is paused, see [Pause the chat](#pause-the-chat)), **Rotate secret** and **Delete** (**Delete** for an **Owner** only).

### Create a widget

1. Press **New widget** (you need an assistant first).
2. **Name** and **Assistant**.
3. **Allowed websites**: one address per line, as protocol and domain only, for example `https://www.example.com`. No page path. Add the address with and without `www` if both are used, and your test site. The console's own address is filled in, so that **Try** works; keep it. Use `*` only for a quick test, never on a live widget.
4. **Who can use the assistant**: see below.
5. Set the look and the start screen (below), then press **Create**.
6. The **Widget created** window shows the **Embed snippet** and the **Identity secret (shown once)**. Copy the snippet for your web team. Give the secret only to the developers who connect your site's sign-in, through a safe channel; it is never shown again.

### Who can use the assistant

- **All visitors** (default): anyone on the allowed sites can chat.
- **Only people signed in to the site**: the assistant answers only visitors your site has identified. The others see a short message ("To use the assistant, sign in to the site.") and, if you fill in **Sign-in page address**, a **Sign in** button to your login page; they cannot type questions. You can replace the message with **Message for visitors who are not signed in**. Chats that anonymous visitors had already started stop within seconds: their next question shows the same message.

Choose the second option for assistants that deal with personal data or reserved services, or to limit traffic and costs. It works only after your web team has connected the site's sign-in to the chat (see [website integration](website-integration.md#signed-in-users)). Information published for everyone should normally stay open to all visitors.

### Look and start screen

- **Style**: **Default**, **Institutional** (public administration look; it takes the color from the site), **Minimal**, **Rounded**. The settings below apply on top of it; **Corner radius** works with **Default** only.
- **Accent color**, **Theme** (light, dark, or as the visitor's system), **Answer rating** (icons or the text "Was this answer helpful? Yes / No"), **Line under messages** (under the visitor's messages: the time only, or their name and time; answers and replies always show who wrote them and when, under the text), **Start screen headings**. A yellow note under the color appears when it is hard to read: white text on it below 4.5:1 (the widget then writes dark text on its buttons by itself), or, with the dark theme, too little contrast with the dark background (below 3:1). The text on buttons is always chosen so it stays readable.
- **Icon of the button and the header**: a built-in icon (**Chat bubble**, **Question mark**, **Headset**, **Sparkle**); **Organization logo (from Console look)**, the logo set under **Settings → Console look**, which this server provides to the widget, so there is nothing to publish elsewhere (without a logo there, the widget shows the chat bubble and the form says so); or **Image at an address**, a square image at an `https://` address. The preview next to it shows the button and the header with the form's colours and icon, without the subtitle, the header buttons and the invitation: use **Try** to see the whole chat. If an image cannot be loaded, the widget shows the built-in icon.
- **Button text** (for example "Ask us", to make the button easier to notice), **Button shape**, **Hint message** (a short invitation next to the button, once per visit) and **Show hint after (seconds)**.
- **Button style**: **Round, or a pill with the button text** (as before), **Round**, **Pill with text**, **Picture** (the icon or image fills a round button with a ring in the accent color) or **Picture with text** (the button text in a bubble beside the picture; the hint shows above the button, as with every style); without a button text, the styles with text show the built-in name in the visitor's language. **Button size**: 56 (standard), 64 or 72 px. With **Image at an address** or the **Organization logo**, **Moving image (optional)** is the address of the same picture in motion (for example an animated WebP that plays once): the button plays it for 5 seconds when the page opens, with the rotating hint and on hover, and shows the still image otherwise and to visitors who reduce motion. An image at another site's address is loaded from that site on every page with the chat, and that site sees the visitor's IP address; the built-in icons and the organization logo are not (the default makes no request to another site).
- **How the hint shows**: **Once per visit** (as before) or **With the suggested questions, in turn**: the hint message, then the assistant's suggested questions in the visitor's language, 4 seconds each, at most three rounds, on the first page of the visit only (later pages keep the button still); a question stays while the pointer is on it, and a click on it asks it. Closing the hint, clicking it or opening the chat stops it; visitors who reduce motion see only the hint message. With only one line to show (no suggested questions), it shows once, as **Once per visit**; a widget for signed-in visitors only shows the hint message alone. **Show the hint message on hover**: also while the pointer is on the button or it has the keyboard focus; it goes a second after the pointer leaves, or with Esc.
- **Position and stacking**: **Position** (bottom right or left); **Stacking order (z-index)** of the button, to set if the button covers the cookie banner or a menu, or is covered by them; **Stacking order of the open chat (z-index)**, empty in most cases: the open chat is then above accessibility tools and cookie banners; **Distance from the side** and **Distance from the bottom** (0 to 400 px), to keep the button away from "back to top" or accessibility buttons.
- **Texts for visitors**: **Default UI language**, the chat's language when the site does not set one and the language of the texts below (a new widget starts with the installation's language; **auto (visitor's browser)** uses the visitor's browser language), **Subtitle** (for example your organization's name), **Introduction**, headings of the suggested questions and of the links, a **Notice** at the top (an outage, holiday opening hours) with an optional link, and **Privacy notice**: the address of your privacy notice, linked at the bottom of the chat.
  - **Ask visitors to confirm they have read the privacy notice** (off by default; needs the address above): before their first question or file (or before asking for or writing to a person), visitors see a short text with the link and an **I have read** button. It is asked once per visitor and widget, and again from every visitor when the address or any text, in any language, changes, or after the days set in **Ask again after (days)**. It is an acknowledgement, not a consent. Without your own text, visitors read "I have read the privacy notice" in their language. With **Add a language** you write the text for a language, by its code alone (`it`, `en`, `pt`…: visitors on `pt-BR` and `pt-PT` read `pt`): words in [square brackets] become the link to the notice, [words](https://…) link another page such as the terms of use. To add a line, for example for minors, paste the whole text your data protection officer approved. **Also ask before** adds **A new conversation** and **A search** (the search of the Help tab and searches from your site): both off by default, a decision for your data protection officer. The AI notice stays visible under the input box.
- **Links on the start screen**: up to 6 (help pages, contact form, online services), each with an icon.
- **Texts in other languages**: as for assistants (see [Texts in other languages](#texts-in-other-languages)), **+ Add a language** adds a tab with the same texts in one more language: the button text and hint message, the start screen texts and links, and the message for visitors who are not signed in. An address left empty (notice link, privacy notice, sign-in page) uses the main one, and no links of its own shows the main links. With texts in other languages, choose a **Default UI language** instead of **auto**: the main texts need a language.
- **Daily token budget**: the most tokens this widget may use per day, counted for this widget only. Empty uses the budget in **Settings**. When it runs out, the widget answers only with quotes and links from your knowledge until midnight UTC. Answers in conversations deleted afterwards still count.

### Features

- **Feedback buttons**, **Show sources**, **Conversation history**.
- **Where the conversation is kept**: **In the browser (also after closing)**, or **Only in the open tab**, which forgets the conversation when the tab closes. Use the second on shared computers (libraries, public counters, kiosks).
- **Voice input**: a microphone button. The browser does the recognition: Chrome and Edge send the audio to their maker's online service.
- **Attachments**: visitors can add files (PDF, Word, text) and screenshots. Images need a model that can see them. With personal data masking on, the text of files is masked; images are not.
- **Help center tabs**: Home, Messages and Help tabs; Help lets visitors browse your knowledge as articles.

### Get the code, try it

- **Embed** shows the line of code for the site, with a **Copy** button. See [website integration](website-integration.md).
- **Try** opens a sample page on the assistant server with this widget, so you can test before the site has the code. The page uses the widget's default language or, if none is set, the console's.

**What you should see.** Every live widget has at least one allowed website; **Try** shows the chat with your look and answers with sources.

### Pause the chat

To stop the chat at once, for example during an incident, while a knowledge source gives wrong answers, or until a problem with an AI model is fixed, press **Pause** in the widget's row (or at the top of **Edit**). Only an **Owner** or an **Admin** can pause and resume. The pause stops this widget only: other widgets of the same assistant, and AI tools that use a **Knowledge for AI tools (MCP)** key, keep getting answers, so pause each widget that should stop. Choose what visitors see:

- **Hide the chat** (the default): pages loaded from then on show no chat button (within a minute). If the site opens the chat from its own button or link, visitors read "The assistant is paused for now. Please try again later." in their language.
- **Show a notice instead**: the button stays, without the hint message, and the chat shows the same sentence instead of the input box. Choose it when visitors need to know where else to get help.

Either way the paused chat also shows the widget's **Notice** and **Links on the start screen**: write the reason and the other channels there (an office phone number, a contact form) before pausing. The pause dialog says what this widget's visitors will read, from its main texts; when only some languages have their own notice or links, it names the languages whose visitors alone see them. When the main texts have no notice, **Show a notice instead** offers **Pause and add a notice**: the widget is paused at once, showing the notice (until you save one, visitors read that the chat is paused, with the widget's links if the main texts have them), and its **Notice** field opens. The notice stays on the start screen after you resume: remove it when you are done. While paused, **Change what visitors see** offers **Add a notice** the same way.

While the widget is paused:

- The assistant answers nobody: new questions are refused at once, also in a chat already open (at the next question the paused message, the notice and the links take the place of the input box, under the conversation, which stays readable; the question stays in it marked "Not sent", and its text waits in the box for when the chat runs again) and on pages that still show the button. Searches and the help center are closed too (when the server runs as several instances, the others follow within about 5 seconds).
- From the moment the pause is saved (within milliseconds), nothing new starts for this widget's visitors: nothing is sent to an AI model (not even to a backup model when one fails), no tool runs (a search in the knowledge, an action such as cancelling an order, a step in the visitor's page), and an action a visitor confirms afterwards is not carried out. An answer the AI model is already writing when you press **Pause** finishes: usually it needs nothing more and the visitor gets it in full; if it would then need a tool, it stops there. A question that had already shown the visitor something (text, or a step done) keeps it, shown as stopped, with the paused message and the widget's notice and links under it. One that had shown nothing yet (waiting for its turn when the server is busy, or still being prepared) ends without an answer: the visitor sees the paused message under the question, whose text also waits in the box for when the chat runs again. None of these counts as a failed answer (in **Overview** or anywhere else); **Conversations** marks them "stopped by the pause", on the answer begun or, when there was none, on the visitor's question.
- Conversations a person on the team already handles, or that wait for one, go on in the **Inbox**, and the team can still take over a conversation there: the visitor then sees it instead of the paused message. A request for a person in a conversation already started still reaches the team, without the AI summary. If a person hands a conversation back meanwhile, the visitor reads that the person left, with the usual paused message. While nobody handles the conversation (after a hand-back, or before anyone takes the request), the paused message, the notice and the links take the place of the input box, as nothing the visitor writes could reach anyone. While the request waits, the paused message says that it stays in the queue and that a person can still reply. A person who takes the conversation brings the chat back; if that person then closes the request, the paused message comes back and the visitor reads only that the request is closed.
- Your team's own AI tools keep working: **Draft with AI** in the **Inbox** and the topic reports in **Insights** are not the visitors' chat.
- The row shows **Paused**, since when and by whom. **Overview → Needs attention** and the readiness check (an **Advice** item that nobody can confirm) keep reminding you until you resume.
- Saving the widget's form neither resumes it nor changes how it is paused. To switch between hiding the chat and the notice, open **Edit** and press **Change what visitors see**: the chat stays paused. If someone else resumed it since you opened the form, the form says who and when, and nothing is paused again.

**Resume** asks for confirmation (when the widget has notices, it shows the main texts' notice and names the languages that have their own, since they all stay on the start screen after resuming, and says where to remove them if they are no longer needed: with **Edit** in the list, from the **Notice** fields in the widget's form). Questions, searches and the help center work again at once, on every server instance; pages loaded from then on show the chat within a minute, and a visitor who still has the paused message on screen sees the chat when they open it again, a minute or more after the message appeared. Pause and resume are recorded in the **Audit log** with who did it and what visitors saw.

### Readiness check

There is no "publish" button: the chat works as soon as the site has the code. So **Embed** also shows the **Readiness check**: what is ready and what is still missing, each with what to do and a button to the page where you do it. It also appears after you save a widget or an assistant when something blocking is still open (once: again only when something else is missing, or the same item for another reason), at the end of **Quick setup**, and on the **Overview**.

- **To do** (red): do not put the chat on the site without it. Examples: no allowed website, no privacy notice address, conversations kept forever, handoff on with nobody to receive the requests, knowledge not synced.
- **Advice** (amber): worth doing. Examples: no quality test, its last run below the pass mark, or another AI model answering first since that run; an AI model near its end date; how the model marks its answers as AI-generated not stated; texts in other languages that visitors would not read as you expect (see [Texts in other languages](#texts-in-other-languages)); a suggested question the knowledge does not answer, a language left without suggested questions while answers are only quotes, or a feed of suggested questions whose reads have failed for a day or whose items are about to stop showing (see [Suggested questions and the sources](#suggested-questions-and-the-sources)); a knowledge source read only in part, or with a much shorter list to accept; the widget is paused (see [Pause the chat](#pause-the-chat)).
- **Decided by a person**: the server cannot know these, so it never ticks them. The data protection officer's review of the privacy notice and of how the chat uses visitors' data, and, for sites that minors may use (public services, schools), that the safeguards are on and that the AI model's terms allow these users. Whoever has the answer presses **Confirm…** and writes who decided and on which document; the console records the name and the date, and **Withdraw** opens the item again. The note is also kept in the audit log, and goes out with the `audit.recorded` webhook event if you send audit events to another system.
- **Confirm as intended…** appears on a few computed items you may want on purpose: answers with quotes only (no AI model), your own notice, in any of the languages the widget offers, when it says in other words that answers come from AI (the check knows "artificial intelligence", "AI", "chatbot", "virtual assistant" and the same words in the widget's other languages; "automated" alone does not say AI), or a safeguard of the template turned off on purpose.
- A confirmation holds for what it covered: your notice's text (and those of other languages), the safeguards, and for the data protection officer's review the settings that change how visitors' personal data is processed: the allowed websites, the AI models and services that receive it, masking of personal data, how long conversations are kept, memory, handoff, webhooks, the privacy notice address (and a language's own) and the acknowledgement asked before the first question (on or off, its texts, when it is asked again), conversation history, the feedback buttons (visitors can add a comment), the weekly insights digest, actions and MCP servers (also an action that starts forwarding the signed-in user's identity), attachments, voice and sign-in. Texts, tone, sources and the look do not reopen it, nor does an AI model or service that no longer receives the data: only a new one does. When one of them changes, the item opens again and shows who confirmed it before: check it and confirm again. A confirmation covers what you read: if someone saves a change to the item while you are confirming it, nothing is confirmed and the window shows the item as it is now, to read before you confirm.

**Common mistakes.**

- An address with the wrong protocol (`http` instead of `https`): the chat does not appear on the site. A path (`/help` in `https://www.example.com/help`) is removed on save, and `https://` is added when missing.
- Forgetting the test site, or the version of the address without `www`.
- Choosing **Only people signed in to the site** before the web team has connected the sign-in: every visitor sees the sign-in message.
- A daily budget so low that answers turn into quotes in the afternoon.

**What not to do.**

- **Delete** a widget in use. **Cannot be undone**: the chat disappears from every site that uses its code, and all its conversations are deleted. Only an **Owner** can do it.
- **Rotate secret** without your developers. The old secret stops working at once, so signed-in visitors are treated as not signed in until the site uses the new one. Do it on purpose (for example if the secret leaked), together with them.
- Leave `*` in **Allowed websites**, or empty the list of a live widget (the chat is then blocked everywhere).

## Knowledge

**What it is for.** Where answers come from. Each source has a type:

| Type | What it reads | When it is updated |
| --- | --- | --- |
| **Website (follow links)** | A start page and the pages it links to, on the same site and under the same folder; respects the site's `robots.txt` | On its schedule, or when you press **Sync** |
| **Sitemap or llms.txt** | Every page listed in a `sitemap.xml` or `llms.txt` file | As above |
| **Single page** | One page | As above |
| **API (JSON)** | A list published by one of your systems (news, events, services, products): each item becomes a document | As above |
| **Suggested questions (feed)** | A list of suggested questions published by one of your systems, such as a portal's most searched pages. Never searched: assistants show its items as suggested questions | As above (daily by default) |
| **Manual / API push** | Files you upload (PDF, Word `.docx`, Markdown, HTML, text, CSV or JSON; up to 20 MB each, an HTML page or a Word file up to 8,388,608 characters of HTML (scripts, styles, comments and noscript aside), 100,000 elements or 200,000 texts between tags) and documents your systems send | When you upload |
| **Verified answers** | Questions with the answer your team wrote | When you save |

The list shows **Source**, **Access** (its access tags), **Status** (**ready**, **queued**, **updating**, **up to date**, **updated in part** or **list to accept** in amber when the last sync kept what it could not read or a much shorter list waits for you (the line below says why, see [Sitemaps, llms.txt and large sites](#sitemaps-llmstxt-and-large-sites)), **update failed** with the last error), **Documents** and **Last update**, with **Documents** (or **Answers**), **Upload files**, **Edit**, **Sync** and **Delete**. At the bottom, **Test search**.

### Add a website

1. **Add knowledge**.
2. **Name** (for example "Help pages") and **Type**: **Website (follow links)**.
3. **URL**: the start page of the section to cover, for example `https://www.example.com/help/`. Only pages under that folder are read. Never put a key or token in it: the addresses of its pages are shown to visitors as sources.
4. **Access tags**: leave `public` for content anyone may read.
5. **Max pages** (200 by default) and **Keep in sync**: **Only when I click Sync**, **Every 6 hours**, **Daily** or **Weekly**. **Daily**, selected already, suits most sites.
6. **Add**. Reading runs in the background; the page refreshes by itself until the status is **up to date**.
7. Tick the new source in each assistant that should use it (**Assistants → Edit → Knowledge sources**). Only an **Owner** or **Admin** can do this: an **Editor** asks one of them.

### Upload files

1. **Add knowledge**, type **Manual / API push**, **Add**.
2. On its row, **Upload files**, choose the files, **Upload**. Each file shows "saved", "unchanged" or an error.
3. A file with the same name replaces the earlier version. Scanned PDFs must go through text recognition (OCR) first. Uploaded files exist only in the assistant's database: keep the originals.

### Check what was read

- **Documents** lists the documents of a source, with their link and date. For a manual source you can also paste a document under **Add or replace a document**.
- **Test search** (bottom of the page): pick an assistant, type a question as a visitor would, optionally add access groups, and press **Search**. You see the passages the assistant would read. If the right page is not among them, the assistant cannot answer well: fix the source first.

### Access tags

`public` = everyone; `users` = any visitor your site has signed in; any other tag = signed-in visitors whose site account belongs to that group (your web team decides the groups). Changing the tags of a source applies at once to all its documents.

### Descriptions

When an assistant has several sources, write in **Description** (under **Add knowledge** or **Edit**) what each one holds, in a few words and in your visitors' language, for example "Offices: opening hours, addresses, phone numbers and e-mails of every office". Search uses the descriptions to tell which source a question is about, so a question about opening hours finds the offices before the many services that mention an office. They count once two or more sources have one: describe them all. Check the effect with **Test search**.

### API sources

For lists your systems already publish (news, events, services, opening hours). Only **Owner** and **Admin** can add, change or test them, because they hold the credentials of another system; editors can sync and delete them. You will usually set one up with technical support and the documentation of the API.

1. **Add knowledge**, type **API (JSON)**, **URL** of the API.
2. Under **API settings**: **Headers (JSON, stored encrypted)** for the key, if the API needs one (never shown again after saving); **Items path** (where the list is in the response; empty if the response is the list); **Title field (required)** and **Content fields (required)**; optional **ID field**, **URL field**, **Publication date field**, **Last update field**; **Date order** (**Day first (31/12/2026)** or **Month first (12/31/2026)**, as the API writes dates with the year last); **Content format**; optional **URL template** and **Document template**; **Pagination**.
3. Press **Test**: you see how many items the first page has and the first documents as they will be stored, without saving anything. A test waits at most 10 seconds and does not try again when the API asks to wait: a sync waits longer, so a slow API can still be added.
4. **Add**.

If the API changes (a field renamed, a much shorter list), the source protects what it has: nothing is deleted, and the error under its **Status** (open **Technical details**) says which field or count to check. Show the message to whoever runs that system.

When the list really is shorter now (for example data that must be removed by law once its publication period ends), press **Accept the shorter list** under the source's **Status** (the line above it says how many items the API lists now, and how many it listed before or how many documents the source holds). After you change a source's settings to narrow it (a filter, for example), its next sync may refuse the shorter list in the same way: accept it once. It shows these numbers again, how many documents will be removed and the first of their titles; **Accept and sync** removes exactly those documents in that one sync. If by then the sync would remove other documents (the API lists other items), or cannot read the API in full, nothing is removed, and the source offers the new list. If another sync changed the list while the window was open, your acceptance is not sent: the window says so, and shows the new list to check when there is one. If a sync is under way, your acceptance is not sent either; when someone else accepted the list, that sync may remove those documents, so check the source once it has ended. Owners, admins and editors can accept; the **Audit log** records who did and how many documents were removed.

### Sitemaps, llms.txt and large sites

A **Sitemap or llms.txt** source protects its pages the same way: when the file suddenly lists less than half of the pages it listed at its last complete sync (a site that sends a cut list looks the same), nothing is deleted, the status reads **list to accept**, the line under it says how many pages it lists now and how many before, and **Overview** shows it under **Health and forecast**. When the site really has fewer pages now, **Accept the shorter list** works as for an API source (above).

A sync that could not read all of a source deletes nothing either, except the pages it found taken off the site (they answered that they no longer exist, or now ask for a sign-in): those are deleted as in any sync, so a page withdrawn by law does not wait for a complete read. Then the line under **Status** first says how many such pages were deleted, and the reasons below say that nothing else was. The status reads **updated in part**, the line says why the read was partial and what to do, and **Overview** shows it under **Health and forecast**:

- **The last sync stopped at the page limit (200) with more pages found**: the site has more pages than **Max pages**. Each sync reads the same pages (the closest to the start page first); the others are missing from answers, and pages taken off the site stay until a sync reads the whole site. Raise **Max pages** (**Edit**, up to 5000), or use the start page of a smaller section.
- **The last sync stopped at the page limit (200) with more pages listed**: the same for a sitemap or llms.txt that lists more pages than **Max pages**. Raise **Max pages**.
- **The sitemap index lists more sitemap files than one sync reads (50)**: add the sitemap files you need as sources of their own (each sitemap file listed in the index has its own address).
- **A sitemap the site lists could not be read** (a website source; its address is shown below the line): the pages that only this sitemap lists are not removed. Sync again later; if it keeps failing, ask whoever runs the site to fix the sitemap.
- **A page could not be read, so the pages linked only from it were not reached** (a website source): a page answered an error or did not answer, or a page read before now asks for a sign-in (often a firewall), so the pages below it are kept (a page asking for a sign-in is deleted itself). Sync again later; if it keeps happening, ask whoever runs the site why some pages do not open.
- **The start page could not be read** (a website source; its address is shown below the line): nothing is deleted. Check the address with **Edit**; if the site moved the page, enter its new address.
- **A page is too large to read whole: only its beginning is in the knowledge. The pages linked only from the rest of it were not reached, so nothing was removed.** (a website source; the address of the page, or of one of them, is shown below the line): a page holds more than a sync reads (8,388,608 characters of HTML, scripts, styles, comments and noscript aside, 100,000 elements or 200,000 texts between tags, far more than real pages: Google reads 2 MB), so only its beginning is in the knowledge and the pages below the rest are kept. If the rest is needed, ask whoever runs the site to split the page. For a sitemap or llms.txt source, or a website page that asks that its links not be followed, the line has only its first sentence, **A page is too large to read whole: only its beginning is in the knowledge.**, and pages taken off the list or no longer linked are deleted as usual.

A website source also reads the site's `robots.txt` first, the file where a site says what may be read. While that file answers an error, the site's rules are unknown, so the sync reads no page, fails and changes nothing; it tries again on its own. When the site does not answer at all, the sync fails the same way and its error says **the site does not answer at …**, with the cause: check the address.

An API source that lists more items than **Max items** says so the same way: **The last sync stopped at the item limit (200) with more items listed**. Raise **Max items**.

### Feeds of suggested questions

A list your systems publish of what visitors look for, such as the most searched pages of a portal, can become suggested questions. Only **Owner** and **Admin** can add, change or test a feed, as for API sources: its items reach every visitor.

1. **Add knowledge**, type **Suggested questions (feed)**, **URL** of the list.
2. Under **Feed settings** the defaults read a `content_feed` feed; for another list, change **Items path**, **Text field** (the phrase visitors see), **Language field**, **Rank field** and the optional **Page field (optional)** and **ID field (optional)**. **Language of items without one**: empty means the installation's language. **Headers (JSON, stored encrypted)** if the list needs an access key.
3. Press **Test**: you see how many items were read and the first ten by rank, each marked **Used** or **Skipped** with the reason (no text, shorter than 3 or longer than 120 characters, looks like personal data, listed already). Of a list with many pages, a test reads only the first ones and shows their items.
4. **Add**, then choose the feed in each assistant that should show it (**Assistants → Edit → Suggested questions: also show**).

At most 100 items are read. An item shows only while the assistant's sources answer it, and only while the feed's **Access tags** include `public`: suggested questions show to everyone who opens the widget. A feed that fails or returns an empty list keeps its last items for 7 days; its **Status** says why it failed. For the same reason **Keep in sync** offers no **Weekly** for a feed.

### Verified answers

The quickest fix for a wrong or missing answer is to write the right one.

1. **Add knowledge**, type **Verified answers**, **Add**. The list of answers opens.
2. **Question**: the first line is the question as shown; add other ways people ask it on further lines. **Answer**: as the assistant should give it (lists and links are fine). **Save answer**.
3. An **Owner** or **Admin** ticks this source in the assistants that should use it (**Assistants → Edit → Knowledge sources**).

You can also **Filter**, **Edit** and **Delete** answers, and **Import CSV** / **Export CSV** (two columns: question and answer; a row whose question already exists replaces its answer). From a conversation, **Correct this answer** opens **Save as verified answer**, where you choose the source (**Save in**). An **Owner** or **Admin** also sees the assistants that use it (**Used by**) and, optionally, a test set that will check it on every run (**Also add to a test set**). In the chat, answers based on them are marked "Verified by the team".

**What you should see.** Sources **up to date**, with a plausible number of documents (a section of 150 pages gives about 150 documents) and a recent **Last update**. **Test search** returns the right page first.

**Common mistakes.**

- A start page too high (the home page reads unrelated sections) or too deep (misses pages next to it).
- Pages behind a login, or built only by JavaScript: nothing, or almost nothing, is read.
- **Max pages** too low: part of the site is missing (the line under **Status** says so).
- **Only when I click Sync** and then nobody clicks: content gets old.
- Adding a source but not ticking it in the assistant.
- Restricted tags on public information: anonymous visitors get no answers from it.

**What not to do.**

- **Delete** a source. **Cannot be undone**: all its documents go, and for a verified answers source all its answers. Uploaded files and verified answers exist only here: keep the originals, or **Export CSV** first.
- **Delete** a document under **Documents** without thinking. An uploaded file cannot be recovered: upload it again. A page still on its site may come back at a later sync.
- Put passwords or keys in a URL: use **Headers** in an API source.

## AI models

**What it is for.** The language model that writes the answers. You can connect a cloud model with an API key from your AI model provider (for example Anthropic, OpenAI, or another service compatible with the OpenAI interface), or a model server on your own hardware (for example Ollama or vLLM: a *local model*, so text never leaves your infrastructure). Without any model, answers are **Quotes only**. Only **Owner** and **Admin** can connect and change models.

**How aliases work.** Assistants do not name a model: they ask for an **alias**. `standard` is what new assistants use; `fast` serves short helper tasks (rewriting follow-up questions, suggestions, summaries) when a model is assigned to it; `private` is often given to a local model for sensitive uses; you can create others. For each alias the models are tried **in order**: if one does not answer, the next takes over. Until you change the order, those connected in the console come first, then those of the server's configuration (for `private`, models on your network first), and usually **Quotes only** last.

The page has two tables:

- **Connected here**: **Name**, **Model**, **Used for** (aliases), **Status** (**On** or **Off**, "sees images", the last characters of the API key, the prices), with **Test**, **Edit** and **Disconnect**.
- **Which model answers**: for each **Alias**, the models **In order**, marked "connected here", "server configuration", "not configured" or "cannot be called" (this server refuses its address: the Overview says what helps). The **↑** and **↓** arrows change the order; unticking **Use for this alias** leaves a model of the server's configuration out of that alias (for one connected here, change its **Used for**); **Back to the usual order** drops the saved order. Each change is saved at once.

### Connect a model with an API key

1. Create the key in your provider's account. Check with your DPO the provider's terms and the region where data is processed.
2. **Connect a model** → **Kind of server**: **Anthropic (Claude)**, **OpenAI**, **Ollama**, **vLLM** or **Another OpenAI-compatible server**.
3. **Name**: only shown in this list.
4. **Server address (base URL)**: filled in for the known kinds; for another server, take it from the provider's documentation (it usually ends in `/v1`).
5. **API key**: paste it. It is stored encrypted and never shown again; later you see only its last characters.
6. **Load the server's models** and pick one in **Model**, or type the model name your provider gives.
7. **Test the connection**: the model is asked for a one-word reply. You should read **Works** and "Replied in …" (milliseconds or seconds) with the reply. Otherwise "It did not work:" with the reason.
8. **Answers for these aliases**: `standard` is ticked. If this is your only model, that is enough.
9. Optional **Price per million input tokens** and **output tokens**, from the provider's price list, in any currency. They are used only for **Estimated cost** on the Overview.
10. Tick **The model can see images** if it can (needed when visitors attach screenshots). For a small local model, fill in **Context window (tokens)**; otherwise leave it empty.
11. Leave **Use this model (when off, the next model in the list answers)** ticked and press **Connect**.

For a **local model**, the address must be reachable from the assistant server, not from your computer: `localhost` means the assistant server itself. Servers on your internal network must also be allowed in the server's configuration: ask technical support. Until then the model is marked "cannot be called".

**The `private` alias** keeps the data in-house: only models marked **on your network** answer it. An outside service (for example a provider your DPO approved under contract) can answer it only if you tick **Trusted with private data**; until then `private` cannot be ticked for it. If no model can answer `private`, its assistants answer with **Quotes only** and the Overview says so. The models on your network answer first, a trusted outside service only when they cannot (the Overview warns while that happens). If you move a trusted service first in its order, the Overview warns about that too. Only `private` makes this promise: another alias, even one served by a local model, may still use outside services for helper tasks and search.

The assistant server judges a model by its address alone. A gateway, proxy or relay on your network that passes the questions on to an outside service counts as **on your network**: do not give it `private` unless your DPO approved the service behind it. Claude always counts as outside, even through such a relay.

When sources are synced, your knowledge (pages, documents) goes to the search model (embeddings) set in the server's configuration, even if it is an outside service: `private` protects visitors' questions, not your knowledge. If the knowledge itself must not leave, ask technical support for a search model on your network.

### Replace a key, test a model

- **New key** (expired, revoked, moved to another account): **Edit**, paste it in **API key** (empty keeps the old one), **Test the connection**, **Save**.
- **Another server address or kind of server**: a saved key is sent only to the address it was saved for. When the address moves to another site, or you change **Kind of server**, paste the key again: otherwise **Save**, **Load the server's models** and **Test the connection** say so under **API key**. A new path on the same site keeps the key. The same holds for the headers of actions and MCP servers, and for the client secret of single sign-on.
- **Test** in the list checks a saved model in one click. Use it after every alert on the Overview.
- **Available until** (optional): the last day the model or its key can be used, when the provider has announced the model's retirement or the key has an expiry date. From 60 days before, the list shows **ending soon** and the Overview and the readiness check warn you. The model keeps answering: connect the next one in time.
- **Where it processes the data**: **Automatic** reads it from the address: **In the EU** for AWS or Google regions in the EU, **Outside the EU** for Claude, OpenAI's standard address and regions outside the EU (London and Zurich included), **Not known** for other providers and for OpenAI's European address, whose region is Europe with Switzerland, not only the EU. A model on your network counts where your server runs (**Settings → Vendor details → Hosting country**). A relay on your network that passes the questions to another provider (LiteLLM, for example) counts there too, though it may send them elsewhere: set its region by hand. When the provider's contract says otherwise, choose **In the EU**, **Outside the EU** or **Not known**. An Azure "EU Data Zone" follows the EU Data Boundary, which may include Norway and Switzerland: check before choosing **In the EU**. Your choice holds for that address and model: when you change either, it goes back to **Automatic**, and the list says so after saving. The list shows it next to each model (**EU**, **outside the EU**, **region not known**).
- **How answers are marked as AI-generated**: as the provider or whoever runs your model server states it: **By the model's provider (upstream)**, **vLLM watermark (vllm-gumbel)** or **Not marked (none)**. With **Not stated**, or a model that does not mark them, the readiness check gives advice. It is your statement: the console does not check it. For the models of the server's configuration, whoever runs the server states it there.
- **After a change of model** (a new model; another address or model; a model turned on again or given other aliases), and after you change an assistant's **Model alias**, the console offers to run again the quality tests of the assistants concerned: press **Run** or **Run all** (each run uses model tokens, so nothing starts on its own), then compare with the last results.

### Automatic fallback

While no model answers (none connected, all of them failing, or the widget's token budget used up), the chat's start screen tells visitors, above the greeting: *The assistant answers with passages from its sources, without writing a summary.* It goes away once a model answers again (within about a minute).

If the first model of an alias fails before it starts writing (key refused, no credit, too many requests, model not found, no answer in time, provider errors), the next one in the list answers, down to **Quotes only**. Visitors see no error, but the answer may come from another model, or be only quotes. A model that fails several times in a row is skipped for a short pause, then tried again. On the Overview, **Answered by a backup** and the alert "…% of answers needed a backup" tell you it is happening and why.

**What you should see.** **Test** says **Works**; under **Which model answers** your model is first for `standard` and available.

**Common mistakes.**

- A key of one provider under another **Kind of server**, or copied with a missing character.
- A model name with a typo: "the model was not found on the server".
- An account with no credit left: answers silently move to the backup.
- `localhost` as the address of a local model running on another machine.

**What not to do.**

- **Disconnect** your only model: answers become quotes only at once, and the stored key is deleted.
- Untick **Use this model** without another model for the same aliases.
- Send keys by e-mail or chat. Paste them only into this form.

## Conversations

**What it is for.** All conversations, newest first. The list shows **Conversation** (its title is the first question; "Handoff requested" when the visitor asked for a person), **Visitor** ("signed in" or "anonymous", with the visitor id), **Messages** and **Last activity**. **Load more** shows older ones. Above the list, **Search titles and visitors** and **Last activity** narrow the conversations loaded so far (use **Load more** to search older ones). At the top, **Export last 30 days (CSV)** and **Export last 30 days (NDJSON)**.

### Read a conversation

Click its title. You see who wrote each message (**Visitor**, **Assistant** or the name of a person on your team), the ratings ("helpful", "not helpful"), answers that failed or were stopped, and the sources of each answer. Personal data masked by the assistant shows as "[e-mail hidden]", "[phone number hidden]" and so on. When the assistant offered a person, its turn reads "Asked the visitor whether they want to talk to a person." (after its own words, if any): it is not an answer, so it has no **Correct this answer**. A conversation with a request for a person says at the top how its wait stands: how long the visitor has waited and when the request ends if nobody joins, or how it ended and how long they waited.

### Understand an answer

**Details** next to an answer opens **Answer details**: total time, time to the first word, tokens, the model that answered, the assistant version, the passages the model read (**Knowledge used**), tools used and a timeline. If the passages were wrong, fix the knowledge; if they were right but the answer was wrong, write a verified answer or adjust the instructions.

### Correct an answer

**Correct this answer** saves the right answer as a verified answer (see [Knowledge](#verified-answers)). It is shown to roles that can change knowledge.

### Export

**Export last 30 days (CSV)** downloads the messages of the last 30 days for a spreadsheet, one per row (conversation, visitor, when, who wrote it, message, rating and comment). **Export last 30 days (NDJSON)** downloads every conversation of the last 30 days in a technical format (one per line). Both contain personal data: keep them safe, delete them when done. Exports are recorded in the **Audit log**.

**What you should see.** Recent conversations with titles that make sense; few "error" badges.

**Common mistakes.** Judging the assistant on one conversation (use **Insights**). Looking for a person's conversations by name: the list shows only ids (`user:…` for signed-in visitors, `anon:…` for anonymous ones), and the search covers only titles and ids of the conversations loaded so far, so narrow by **Last activity** and use **Load more**.

**What not to do.** **Delete** a conversation. **Cannot be undone**; only owners and admins may. To erase everything about one person, use **Settings → Erase a visitor's data**.

## Inbox

**What it is for.** Conversations where a visitor asked to talk to a person. How to answer is in the [operator guide](operator-guide.md). As an admin, make sure that:

1. the assistant offers the handoff (**Assistants → Edit → Human handoff**), with a message that sets expectations (for example when someone will answer), a **Maximum wait** your team can keep, and a **Contact link**, **Office phone** or **Office e-mail** for times when nobody is available (visitors get them when nobody joins in time);
2. the people who answer have the **Agent** role (or **Owner** / **Admin**): **Editor** and **Analyst** can read the Inbox but not answer;
3. someone keeps the Inbox open during opening hours: requests appear there only, with no e-mail (unless technical support connects a help desk through webhooks). Above the list you can turn on **Sound when a visitor starts waiting** and **Browser notification when a visitor starts waiting**: they work only in that browser, while the console is open in a tab;
4. the **Team name shown to visitors** is set if your organization prefers a team name to personal names.

A request that ends without a person leaves **Waiting** and is listed under **Resolved**, marked **Nobody joined in time** (the **Maximum wait** passed) or **Cancelled by the visitor**, with how long the visitor waited. A reply still reaches the visitor while their chat is open: under such a request the reply box says so.

## Quality tests

**What it is for.** Test sets of real questions with what a good answer must contain. Run them after every change of instructions, knowledge or model, to see whether quality went up or down before visitors notice. The list shows **Test set**, **Assistant**, **Questions**, **Last run** and **Score**, with **Open**.

### Create a test set and add questions

1. **New test set** → **Name**, **Description**, **Assistant** → **Create**.
2. **Add question**:
   - **Question**, as a visitor would write it;
   - **Reference answer** (optional): an AI model compares the answer with it and gives a score from 1 to 5;
   - **Must include**: short phrases the answer must contain, one per line (a figure, a deadline, the name of a form);
   - **Must not include**: phrases it must not contain;
   - **Must cite**: the page address, document id or part of a title it should cite;
   - **Expected behavior**: **Not checked**, **Answer**, **Refuse** or **Hand off**;
   - **Earlier conversation** (optional, for follow-up questions): lines starting with `User:` or `Assistant:`;
   - **Visitor access groups** and **Tags** (optional).
3. **Add**. **Import** takes many questions at once (one per line); **Insights → Add to a test set** and **Correct this answer** add questions too.

### Run and read the results

1. In **Run**, keep the **Assistant** and **Version** (**Live**) or pick an earlier version to compare, keep **Let an AI model compare answers with the reference answers** ticked, press **Run test set**. It runs in the background and uses model tokens; no conversation is stored and actions do not run.
2. **Runs** shows each run: "x/y passed", **Score** and **Tokens**. **Results** opens the details: failed questions first, each check with its percentage, and "got worse" or "now passes" compared with the previous run.

**What you should see.** Start with 10 to 20 questions. Aim for at least 80% passed, and nothing that got worse after a change.

**Common mistakes.**

- **Must include** phrases that are too exact: the model words things its own way. Check the key fact (a number, a name), not a whole sentence.
- **Must cite** a page whose title has changed.
- Comparing with reference answers without an AI model connected: the comparison needs one.
- Very slow local models: questions run out of time. Ask technical support.

**What not to do.** **Delete test set**: **Cannot be undone** (questions and run history). Deleting a single question asks first and cannot be undone either. Large test sets run again and again cost tokens.

## Insights

**What it is for.** What visitors ask and where the assistant falls short, for the weekly review. Pick 7, 30 or 90 days.

- **Figures**: **Conversations**, **Resolved by the assistant**, **Questions**, **Answered from knowledge**, **Handoffs to people**, **Satisfaction**, **Ratings**.
- **Topics**: press **Analyze the last … days** to group the questions by what people need. The groups that go worst come first, with the share of problems and a **Suggested article** to write or update, with an outline. It runs in the background and sends the questions to the AI model.
- **Knowledge gaps**: the questions without an answer, most frequent first. **Write the answer** saves a verified answer; **Add to a test set** makes it a test question. A question copied from a visitor stays marked *A visitor's words* until you rewrite its first line, and until then it is not offered as a suggested question.
- **Searches without results**: searches typed in a search box connected to the assistant that found nothing.
- **Answers rated not helpful**, with the visitor's comment, and **Correct this answer**.
- **Top questions**: **Add to suggested questions** puts one into an assistant's suggested questions, in the language you choose, with personal data masked. Rewrite it as your team would ask it: until you do, it is marked as a visitor's words.
- **Tools** used, **Guardrails** (refused questions and replaced answers).

The **Viewer** role (statistics only) sees the figures, the topics and the tools, but not what visitors wrote: instead of knowledge gaps, searches without results, rated answers and top questions it sees one box, **What visitors wrote**, that says why. Its figures still count everything. Topics grouped by shared words (when no AI model could group them) are named after a visitor's question, so the viewer sees them as **Group 1**, **Group 2**…, without a suggested article; so are all topics of analyses made before this version. A viewer does read verified answers and test questions: questions copied there from a visitor are saved with e-mail addresses, tax codes, IBAN, VAT, card and phone numbers masked.

**Common mistakes.** Reading **Resolved by the assistant** as satisfaction: a visitor who leaves without rating counts as resolved. Read it together with **Satisfaction** and **Handoffs to people**.

**What not to do.** Nothing here deletes anything. The topic analysis uses model tokens.

## Team and sign-in

**What it is for.** Personal console accounts, their roles, how they sign in and their two-step verification. Only **Owner** and **Admin** see this page.

People sign in in one of two ways: with **single sign-on** through your organization's identity provider (for example Microsoft Entra ID, Google Workspace, Okta or Keycloak), or with **a password of the console's own**. Owners and admins who use a password also need **two-step verification**: an authenticator app on their phone, or a passkey (fingerprint, face or PIN on their device, or a security key). Every organization allows passwords until an Owner first signs in with single sign-on (see [Passwords](#passwords)). Admin keys keep working in every case.

### Invite someone

1. Under **Invite**: **E-mail**, **Name**, **Role** → **Invite**.
2. Where passwords are allowed, the console then sends the person a set-password link by e-mail. If the server cannot send e-mail, a window shows the link once: **Copy** it and give it to the person yourself, privately. An invitation link lasts 72 hours and works once.
3. The person opens the link and chooses a password (15 to 128 characters: a sentence they remember works well). An **Owner** or **Admin** then sets up two-step verification straight away (**Set up two-step verification**: **Authenticator app** or **Passkey**) and saves the ten **Recovery codes** shown once (copy, download or print).
4. With single sign-on, the person chooses **Sign in with single sign-on** with the same e-mail.

They show as "invited" until their first sign-in, then "active". The **Sign-in** column says how each person signs in, **Two-step verification** which one they have (or by when they must set it up).

Only an **Owner** sends the link to an Owner or Admin: when an Admin invites one, the console says that an Owner sends it.

### Manage people

1. To change a role, pick it in the person's row: it applies at once and ends their open sessions. Someone promoted to Owner or Admin without two-step verification may postpone it for 7 days (**Later (required from …)**), then must set it up. If their password came from an Admin's link, it is cleared with their two-step verification: send them a new link.
2. **Disable** blocks access for a while (a long absence); **Enable** gives it back. **Remove** deletes the account; their past replies stay in the conversations.
3. **Send set-password link** (when the server cannot send e-mail: **Copy link** for someone without a password yet, **New password** for someone who has one): a new password for someone who cannot use **Forgot password?**, or a new invitation. A link for someone who already has a password lasts 30 minutes. A new link ends the older ones.
4. **Reset verification**: for someone who lost their phone or passkey and has no recovery code left. It asks first; their authenticator app, passkeys and recovery codes are removed and they are signed out; an Owner or Admin sets up two-step verification again at the next sign-in. The person gets an e-mail.
5. **Unlock** appears when the row shows **sign-in held** (many wrong passwords or codes). It lets the person's attempts through again at once; otherwise the hold ends by itself after 15 minutes (longer after repeated wrong codes).

For an Owner or Admin, only an **Owner** sends a set-password link or resets their two-step verification.

### My account

Everyone who signs in with a password finds **My account** in the account menu: **Change password**, set up or replace the **Authenticator app**, **Add a passkey**, **Make new recovery codes**, and **Sessions** with **Sign out other sessions**. Owners and Admins cannot turn off two-step verification (remove their last authenticator app or passkey).

### Set up single sign-on (with your IT)

An **Owner** does this (also changing the provider or removing it).

1. Your IT creates a web application in the identity provider with the redirect address shown on this page (**Copy**). Ask them to require multi-factor authentication for it: the console does not ask for two-step verification after single sign-on.
2. Fill in **Issuer URL**, **Client id** and **Client secret** given by IT.
3. **Allowed e-mail domains**: your organization's domains.
4. **Create accounts on first sign-in**: **Off: invited people only** is the safest choice.
5. Keep **Single sign-on enabled** ticked, press **Save**. Then try **Sign in with single sign-on** in a private browser window before you sign out; your admin key keeps working.
6. When an Owner first signs in with single sign-on, passwords are turned off for your organization: from then on everyone signs in with single sign-on, and the Owners get an e-mail about it.

### Passwords

The **Passwords** card shows whether **Allow passwords in this organization** is ticked. Only an **Owner** changes it.

- **To allow passwords again**, tick it. The card lists the people who still have a password from before: tick **Keep their passwords** to let them use it, otherwise they need a new set-password link. Their two-step verification stays.
- **To turn passwords off**, single sign-on must be enabled and an Owner must have signed in with it since it was last changed; the card says so when that is missing. People signed in with a password are signed out, and open set-password links stop working.
- **While passwords are off**, single sign-on cannot be switched off, removed or moved to another provider, its e-mail domains must still include an Owner who signs in with it, and the last such Owner cannot be demoted, disabled or removed. Turn passwords on first. After changing the client secret, try it in a private window before you sign out.

### If someone cannot sign in

- **Forgot their password**: **Forgot password?** on the sign-in page (shown when the server can send e-mail), or send them a set-password link.
- **Lost their phone or passkey**: **Use a recovery code** at sign-in; with none left, **Reset verification**.
- **"E-mail or password is wrong, or there were too many attempts"**: check the e-mail, wait a few minutes, or **Unlock**.
- **"Your access has been deactivated: ask an owner or administrator."** (from version 1.0.46): the person was disabled. Only someone who enters the right password reads this; anyone else gets the message above. **Enable** them if they should get back in.
- **Nobody can get in** (the only Owner lost their phone and recovery codes, or single sign-on stopped working while passwords are off): sign in with an admin key (**Other ways to sign in**), or ask whoever runs the server to use the `console-access` command ([operations](../../operations.md#console-access)).

The address of a webhook, action, MCP server, AI model server, or API or feed source may hold a key (a Slack or Teams webhook address is one). People who cannot change it (Editors, Analysts, Agents and Viewers) see only its site, such as `https://hooks.example.com`. Website, page and sitemap sources show their whole address to everyone, since their pages are cited to visitors.

**Common mistakes.** Inviting an e-mail different from the one in the identity provider. Making everyone an admin. Giving operators the **Editor** role: editors cannot answer visitors. Giving a manager who only needs numbers the **Analyst** role: analysts read and export conversations; **Viewer** shows the statistics only. Sending a set-password link through a shared mailbox or channel: whoever opens it first sets the password.

**What not to do.** **Remove single sign-on**: people who sign in with it are signed out at once (passwords and admin keys keep working); while passwords are off it is refused. You cannot change or remove yourself, so nobody locks themselves out by mistake: leave at least two owners. The last owner who is not disabled cannot be demoted, disabled or removed, not even with an admin key: make someone else an owner first. Only an **Owner** changes the retention period, deletes an assistant or a widget, turns passwords on or off, and sets up, changes, switches on or off and removes single sign-on: whoever controls the identity provider can sign in as any invited person, a wrong client, secret or e-mail domain locks everyone out of signing in with it, and switching it off locks out people who sign in only through it. An **Admin** sees single sign-on and the Passwords card read-only, with a line that says why.

## Settings

Only **Owner** and **Admin** see this page.

### Data and usage

- **Delete conversations after (days)**: how long conversations, attachments and what the assistant remembers are kept, counted from the last message. 90 to 180 days is recommended; decide with your DPO. Empty keeps them forever and shows a warning; if technical support has set a default on the server, the empty field shows it in grey and uses it. Only an **Owner** can change it: for an **Admin** the field is read-only, with "Only an Owner can change how long conversations are kept.", and **Save** keeps the other values.
- **Daily token budget per widget**: the daily budget of every widget that has none of its own. Each widget counts its own use: it is not a pool they share. Empty uses the server's default, shown in grey in the field.
- **Weekly insights digest**: every 7 days, analyzes the week's questions into topics and sends the summary to a webhook (technical support connects it, for example to your team chat).

Press **Save**. Expired data is deleted for good by an hourly job.

### Console look

Makes the console look like your organization's own tool. Everyone who signs in sees it, whatever their role; only **Owner** and **Admin** can change it.

- **Name**: replaces "m-ai-a" in the menu, on the sign-in page and in the browser tab ("Settings · *your name*"). Up to 60 characters.
- **Subtitle**: the line under the name. Empty shows "Admin console" in each person's language.
- **Logo or icon**: **Choose an image…** (PNG, JPEG or WebP, up to 200 KB; SVG is not accepted). It appears next to the name and as the browser tab icon. A square image works best; other shapes are fitted on a white tile. **Remove logo** brings back the built-in icon. Widgets can show the same logo on their button and header (**Widgets → Edit → Icon of the button and the header → Organization logo**).
- **Accent color**: buttons, links and highlights. The text color on buttons and a lighter shade for the dark theme are worked out automatically. If the color is too light to read on white, a warning says so: choose a darker shade. **Default** brings back the standard blue.
- **Support contact**: whom to ask for help, for example "IT help desk, ext. 1234". It appears in the account menu and on the sign-in page as "Need help? …". An e-mail address or an `https://` address becomes a link.

The **Preview** shows the top of the menu as you type. Press **Save**: the console changes at once, without reloading. **Restore the default look** removes everything set here. Every change is recorded in the **Audit log**.

The sign-in page shows your look when this server serves only your organization; on a server shared by several organizations it keeps the standard look.

### Vendor details

Who supplies and runs this installation, for the documents a data-protection officer or a tender asks for: **Legal name**, **Registered address**, **Data protection officer or privacy contact**, **Security contact** (an e-mail address or an `https://` page where people report a vulnerability), **Support period (months)** (how long each version receives security updates), **Hosting provider** and **Hosting country** (EU countries are marked "EU"). Models on your own network count as processing data in the EU only when the hosting country is in the EU. The details are the same for the whole server. Leave a field empty until you know it, then press **Save**. On a server shared by several organizations the operator of the server sets them, and you read them with "Set by the operator of this server.".

### API keys

Keys for technical integrations. Under **Scope** choose **Knowledge for AI tools (MCP)**, offered first (lets other AI tools read your knowledge; **Knowledge the key may read** limits what they read), or **Full admin access** (the whole admin interface). **Create key** shows the key only once. **Rename** changes only the name (shown at the bottom of the menu while someone is signed in with that key); the key keeps working. **Revoke** stops it at once; the key you are signed in with cannot be revoked (sign in another way first). Only an **Owner** can create, rename or revoke a key with **Full admin access**; an **Admin** reads "Only an Owner can change this key." next to it. Create keys only when technical support asks, and revoke the ones nobody uses (see **Last used**).

Keys made before version 1.0.45 start with `ea_admin_` or `ea_mcp_` instead of `ga_admin_` or `ga_mcp_`: they still work, but may stop from version 1.0.48. Create a new key, switch the integration to it, then **Revoke** the old one.

### Erase a visitor's data

1. Find the visitor id in **Conversations**, column **Visitor** (`user:…` for a signed-in visitor, `anon:…` for an anonymous one).
2. Paste it in **Subject id**, press **Erase** and confirm "Erase every conversation of …?".
3. You read "N conversations deleted." What the assistant remembered about that person is deleted too, and the erasure is recorded in the **Audit log**.

Copies sent elsewhere (a help desk, an export) are not reached: erase them there too. See the [privacy guide](privacy-and-data.md#requests-from-the-people-concerned).

**Common mistakes.** Lowering retention from a year to 30 days: within an hour, everything older than 30 days is deleted. Export first if you need it. Pasting an incomplete id.

**What not to do.** **Erase**: **Cannot be undone**. **Revoke** a key that an integration still uses: it stops at once. Keeping keys in documents or e-mails.

## Audit log

**What it is for.** A record of every change made through the console or the admin interface, every conversation export and erasure, every console sign-in and refused sign-in. Entries cannot be edited or deleted; they are kept 400 days by default (a server setting). Only **Owner** and **Admin** see it.

The table shows **When**, **Action**, **What** (the name or id of what changed) and **By**; **not done** marks a refused attempt. **Details** opens the entry with the IP address and, under **Technical details**, everything recorded (secrets hidden). Narrow the list with **What was changed** (a kind of change, or **Everything**), **From** and **To**, or type the id of what was changed (for example `wgt_…`) in the search box.

Use it to find who changed an assistant and when, to check exports and erasures with your DPO, or to see what changed just before a problem began. Reading a conversation is not recorded: only changes, exports and erasures.

**What not to do.** Nothing can be deleted here. Entries hold staff IP addresses: do not share them outside the people who need them.

## Other pages

**Actions**, **Playbooks**, **MCP servers** and **Webhooks** connect the assistant to other systems: look up an order, open a ticket, follow a procedure step by step, send events to a help desk. Set them up with technical support; the technical documentation is in [tools](../../tools.md) and [MCP](../../mcp.md).

**MCP servers: approving tools.** A connected MCP server offers tools, for example "open a ticket". The assistant uses a tool only once a person signed in as **Owner** or **Admin** approves it under **MCP servers → Tools**, and the AI model reads the description that was approved. Each tool shows its title first: the words visitors see in the chat on every call and when they are asked to confirm one (a tool without a title, or with spaces only, shows the name the chat makes of it, the server's label and the tool's name, for example "Help desk: open ticket"), with the tool's name under it. A tool the server adds waits there as **New**. A tool the server changes shows **Modified**, with the approved text and the new one side by side, and the assistant does not use it until you approve the change. **Ask the visitor before each call** is on for every tool you approve: untick it only for a tool you have checked only reads data, even when the server says so. A tool is marked when the server's text had invisible characters (removed before you read it), when the server lists two tools with the same name (only the first is kept), or when its input fields cannot be checked before a call. Other roles, and an admin key, can see the tools, not approve them. Each approval is in the audit log. The list of MCP servers shows how many tools wait for approval, and whether each tool in use asks the visitor first. In an assistant's form (**Advanced settings → MCP servers**) each server says how many of its tools the assistant can use and how many wait for approval. Tools that servers offered before the update to version 1.0.45 were approved automatically, as they were: look at them once under **Tools**, above all those that run without asking.

## A weekly routine

About half an hour a week keeps the assistant improving:

1. **Overview**, last 7 days: any alert under **Health and forecast**? Anything under **Needs attention**?
2. **Insights → Topics → Analyze the last 7 days**: pick the one or two topics that go worst.
3. For each, write or fix the page on your site, or add a verified answer.
4. **Knowledge gaps**: **Write the answer** for the most frequent ones.
5. **Answers rated not helpful**: read the comments, **Correct this answer** where needed.
6. Add the questions you fixed to your test set, then **Run test set**.
7. Once a month: check **Team and sign-in** (people who left), unused **API keys**, and the **Audit log** for exports and erasures.
