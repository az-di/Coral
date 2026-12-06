# Testing the bot on Photon (Pro plan)

This walks through testing the planning bot on a Photon **Pro** project, from
"does the line work at all" to a full group plan. Each step tells you what to
look for in the iMessage app and in the server terminal.

**Pro-plan facts that shape the test** (from Photon's Stable/Spectrum docs):

- Pro uses a **shared pool of lines**. Each person is routed through a pool
  number, which can differ from person to person. The bot sends each member
  the proposed time in a 1:1 chat, so that private chat may come from a
  different number than the group.
- A shared line **only messages people registered as Users** of your project.
  Anyone else fails with `Target not allowed for this project`.
- Pro **can't create group chats** and gets **no group-change events**
  (members added or removed, renames). Photon doesn't say whether a pool line
  receives messages in a group that a *person* creates. **Step 4 checks this.**
  If it fails, groups need the Business plan (a dedicated line).

## 0. Prerequisites

- Node 24 (`node --version`) and this repo with `npm install` done.
- Your Photon project ID and secret: [app.photon.codes](https://app.photon.codes),
  then your project, then **Settings**.
- 1–2 friends with iPhones who agree to test. You'll register their numbers.

## 1. Register everyone as Users

In the [dashboard](https://app.photon.codes), go to your project, then
**Users**, and add yourself and each tester. The Photon CLI's
`photon spectrum users add` does the same thing.

Add each person's handle exactly as iMessage sends it. If you're unsure, have
them text [debug.photon.codes](https://debug.photon.codes). It replies with the
exact phone number or email Apple is sending from. If it reports an email, they
can switch to their number in **Settings → Messages → Send & Receive → Start
new conversations from**.

## 2. Configure and start the bot

Create `.env` in the repo root:

```
MESSAGING_PROVIDERS=photon
SPECTRUM_PROJECT_ID=your-project-id
SPECTRUM_PROJECT_SECRET=your-project-secret
PHOTON_INBOUND=stream
BOT_NAME=coral
DEFAULT_TIMEZONE=America/Los_Angeles
SCHEDULER_INTERVAL_MS=15000
```

Leave Supabase, Google, and Anthropic blank for the first run. The bot then
uses the in-memory store, rule-based parsing, and template messages, so there
are fewer moving parts. `stream` mode keeps a connection open to Photon, so you
don't need a tunnel or public URL.

Start it with the env file loaded:

```bash
node --env-file=.env src/index.ts
```

You should see `[server] listening on :3000 (messaging: photon)` and
`[photon] listening for iMessages on the Spectrum stream`. If you see
`Could not connect to Photon`, re-check the project ID and secret.

## 3. Check the line with a direct message

You need your project's line number. Find it under **Lines** in the dashboard,
or run `photon spectrum lines ls`. Text that number from your iPhone:

> hi

**Expected:** within a few seconds the bot replies *"Hi! I plan things for
group chats. Add me to your group…"*. That proves inbound and outbound both
work, and that the bot can reach you privately, which is where you'll vote.

If nothing arrives:

- No log line at all: your handle probably isn't registered (step 1).
- A `Target not allowed` error in the terminal: the registered handle doesn't
  match the one iMessage uses. Use the debug line.

## 4. Check that a group works on Pro (the deciding test)

1. On your iPhone, create a new iMessage group with a registered friend and
   the line number.
2. Send: `@coral lunch tomorrow`

**Expected:** the bot replies in the group with "On it!… I'll message each of
you privately with a time to vote on.", then asks you how long lunch should
take: "…0001, how long should lunch take? I'm guessing about 90 minutes."
Nothing is proposed until you answer. Reply `sounds good` (or tapback 👍 on the
question) in the group. The bot says "Great, 90 minutes for lunch it is." Then
you and your friend each get a private message from the bot, like:

> Hi! …0001 is planning lunch. Can you make it?
>
> Mon, Oct 26, 11:00 AM–12:30 PM
>
> 👍 yes, 👎 no, ❓ maybe. Please answer by …

The time is never posted in the group. Only the start, the length question, and
the final result are. If you don't answer the length question, the bot uses its
guess after 10 minutes. Replying `2 hours` instead would plan 2-hour lunches;
only your answer counts, since you started the plan.

**If the bot never responds in the group** (and the terminal shows nothing),
the Pro shared pool isn't delivering group messages. Stop here. Groups need
the Business plan. Ask Photon support ([help@photon.codes](mailto:help@photon.codes))
to confirm. Don't continue with group testing until that's settled.

**If the terminal shows the message but sending fails**, copy the error. A
`Target not allowed` here means a group member isn't registered (step 1).

## 5. Vote and lock a time

Everyone votes in their own private chat with the bot, never in the group. The
bot proposes one time at a time. For lunch only two 90-minute lunches fit
between 11 and 2 (the bot never proposes times outside an activity's usual
hours), so this walks through both. Test each voting style in this order (you
plus one friend):

| Who | Action, in your private chat with the bot | Expected |
|---|---|---|
| You | Tapback thumbs down on the bot's message | A no from an essential member moves on right away. You and your friend each get a new private message: "That time didn't work for everyone, so how about this for lunch instead?" with the second lunch time. Nothing is posted in the group. |
| Friend | Reply `maybe` | The bot confirms privately: "Got it, you're a maybe for lunch on …". It's still waiting for you. |
| You | Reply `yes` | The new time now has a yes or maybe from everyone, so the bot posts **Locked in: lunch, …** (after a party emoji) in the group. |

A tapback needs no confirmation. A typed reply that isn't yes, no, or maybe gets
"Sorry, I didn't catch that…". Typing `yes` or `no` in the group does nothing.

A time with a yes or maybe from every essential member locks right away. A no
from an essential member moves on to the next-best time, never one offered
before. Otherwise the bot waits for the deadline, then locks the time if it has
at least one yes or maybe and no essential no; if not, it moves on. People who
voted get no reminders.

## 6. Running out of times (optional)

Start a new plan in the same group: `@coral drinks friday`, and reply
`sounds good` to the length question. Then have
someone reply `no` in their private chat to each time the bot offers.

**Expected:** each no brings everyone a private "That time didn't work for
everyone, so how about this…" with a new time that doesn't overlap any earlier
one. When no drinks-hours time is left, the organizer gets a numbered list in
their private chat and replies with a number to lock it. The group is told the
organizer is picking, then gets the locked time.

## 7. Reminders and deadlines (optional, quick version)

The deadline is the sooner of 24 hours or halfway to the proposed time. To
see reminders in minutes instead of hours, ask for something happening soon:

```
@coral coffee today for 1 hour
```

Saying the length up front skips the length question.

Then have one person not vote. With `SCHEDULER_INTERVAL_MS=15000`, they get up
to 3 private reminders as the deadline approaches (none 10 PM to 8 AM local). Reacting to or replying to a
reminder counts as a vote too. At the deadline the bot decides without them and
tells them the outcome privately.

## 8. Add the optional services

Each one is independent. Add it to `.env` and restart:

- **Claude** (`ANTHROPIC_API_KEY`): better request parsing, friendlier wording.
- **Google Calendar** (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, plus a
  public `PUBLIC_BASE_URL`): members get a connect link by DM, and the bot
  waits up to 10 minutes for connections before proposing. The OAuth redirect
  needs a public URL, for example from a `cloudflared` tunnel.
- **Supabase** (`SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`, after running
  `supabase/migrations/*.sql`): plans survive restarts.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Could not connect to Photon` at startup | Wrong project ID or secret |
| DM works, group is silent | Pro shared pool not delivering group messages (step 4) |
| `Target not allowed for this project` | Recipient not registered under Users, or handle mismatch (use debug.photon.codes) |
| Bot ignores `@coral …` | `BOT_NAME` doesn't match what you typed after `@` |
| Bot says "still working on …" | A plan is already open in that group; finish voting on it first |
| Nothing is proposed after "On it!" | The bot is waiting for the organizer to answer the length question; reply `sounds good` or a length like `2 hours` in the group |
| No private message with the time | That person isn't registered under Users; the group is told who couldn't be reached |
| Bot asks "Reply to my message about the one you mean" | You're voting in two plans at once; reply to (or tapback) that plan's message instead of typing on its own |
| Times look off by hours | Set `DEFAULT_TIMEZONE` to your IANA zone |

Webhook mode (`PHOTON_INBOUND=webhook`) is for deployed servers. Set
`SPECTRUM_WEBHOOK_SECRET`, configure Photon to POST to
`${PUBLIC_BASE_URL}/webhooks/photon`, and the SDK verifies the signature.
