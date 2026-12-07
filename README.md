# DH_Next: group-chat planning agent

Add the bot to a group chat (iMessage or Discord), @mention it with a rough request
("dinner sometime next weekend"), and it finds a time that works for everyone.
It reads free/busy from connected calendars, then messages each member privately
with one proposed time. People vote in their own chat with the bot, with a
thumbs-up / thumbs-down / question-mark reaction or a yes / no / maybe reply. If
the time doesn't work, everyone privately gets the next-best one. The group chat
only sees the start of the plan and the locked-in time.

If the request doesn't say how long ("dinner next weekend"), the bot uses the
activity's usual length: dinner and drinks 2 hours, lunch and brunch 90 minutes,
breakfast 90 minutes, coffee 1 hour, movie 2.5 hours, game night 3 hours, and 2
hours for anything else. Nobody is asked. Anyone in the plan can change it
("@coral make it 3 hours"); the group hears who changed it and how to change it
back. Changes by anyone but the organizer wait out a cooldown of 5 minutes
(`DURATION_CHANGE_COOLDOWN_MINUTES`).

## How a plan flows

```
@coral dinner next weekend          (in the group)
        │
        ▼
 collecting ── group: "On it!"; DMs: "connect your calendar" links, wait ≤10 min
        │
        ▼
 proposed (round 1) ── one time, DMed to each member
        │  votes, in each person's DM with the bot: reactions on that message
        │    (thumbs up = yes / thumbs down = no / question mark = maybe) or replies ("yes", "no", "maybe")
        │  reminders: up to 3 per person, by DM, a day, 3 hours and 30 minutes before the deadline (none 10 PM–8 AM local), to people who haven't voted. "stop" mutes them. `@coral nudge` (organizer) DMs everyone still out, at most every 2 hours
        │  deadline: 24h or halfway to the time, whichever is sooner
        ├── yes/maybe from every essential member ▶ locked ✓ (posted to the group)
        ├── deadline, at least one yes/maybe ─────▶ locked
        └── an essential "no", or deadline with ─▶ next round: the next-best time, DMed to everyone
            no yes/maybe
                                                    (never one offered before) … and so on
                                                    ▼  no times left
                                             organizer_pick ── organizer gets the closest options by DM,
                                                               replies with a number ──▶ locked
```

A vote counts when it's a reaction or reply to the bot's message about that plan,
or plain text in the DM when the person has only one plan waiting on them. A vote
on a time from an earlier round gets the current time back instead. Votes typed in
the group chat are ignored. If the bot can't DM someone, the group is told once,
and that person is left out of the vote.

A request can say how long itself ("a 3 hour hike saturday"), and that wins over
the default. Lengths in changes are read the same way: "3 hours", "90 min", "an
hour and a half", or a bare "3" (hours up to 12).

After an essential "no" the next round starts straight away, for everyone. If
`FOLLOW_UP_WAIT_MINUTES` is set above 0, the person who said no is first asked
"Is there a time that works better for you?" and the round waits up to that long
for them. That question is off by default (the value is 0).

Organizer commands ("@coral nudge", "@coral need at least 3", "make it 3 hours") work in the
group chat. Sent in a private chat, the bot replies "Send that in the group chat." and
changes nothing, so the group only ever sees one copy of a command.

Thanks in a private chat ("k thx", "ty", "thx!") is not a vote. The bot answers 👍 at most.

Vote deadlines avoid quiet hours (10 PM to 8 AM, the plan's timezone). A deadline that
falls in them moves to 8 AM, if that's still before the proposed time, or to 10 PM otherwise.

Constraints people volunteer are saved for the plan and avoided in every later
round. "I can't do Saturday" works in the group or privately. A private reply
that carries a no and a constraint ("no, I can't do Saturdays") does both: the no
ends the round, and Saturday is avoided in the next one. A time someone suggests
while a round is open ("next Sunday evening works better") goes to the organizer
to decide yes or no. A yes moves the next round to that time; a no keeps the round
as it was.

Quorum defaults to everyone. The organizer can mark people optional or required
by name, when starting the plan or any time after: `@coral dinner next weekend,
Sam is optional`, `@coral Sam and Priya are required`, `@coral make Theo optional`.
Phone numbers still work (`optional: +15551234567`). An optional member's "no"
lowers a slot's score but doesn't block it.

iMessage doesn't give the bot contact names, so people tell it theirs (Discord
display names are picked up automatically):
`@coral I'm Sam`. If a name is unknown or matches more than one person, the bot
asks once. An unknown name is applied as soon as that person introduces themselves,
and the organizer answers "Which Sam?" with the full name (`@coral Sam Patel`).

## Stack

| Layer | Choice |
|---|---|
| Messaging | Pluggable providers: Photon Spectrum (`spectrum-ts`, cloud iMessage) by default, Sendblue as an alternative, Discord alongside either |
| Backend | Node 24 + TypeScript (run directly via Node type stripping), Express |
| Database | Supabase Postgres (`supabase/migrations`), in-memory fallback for dev/tests |
| Calendar | Google OAuth, `calendar.freebusy` scope only |
| Slot finding | Deterministic code, no LLM |
| LLM | Claude (`claude-sonnet-5-5`) parses requests and writes friendly copy; rules/templates as fallback |
| Scheduler | In-process interval for grace periods, reminders, and deadlines |

## Layout

```
src/
  index.ts               entry: wires repo, providers, brain, coordinator, scheduler
  server.ts              Express: provider webhooks, /health, calendar routes
  config.ts              env config; every integration is optional
  types.ts               domain types (mirror the SQL schema)
  time.ts                Intl-based timezone helpers
  db/                    Repo interface, Supabase + in-memory implementations
  messaging/             provider contract, registry, router, @mentions, vote parsing
    providers/           one folder per provider: photon, sendblue, discord, console
  calendar/              signed connect links, Google OAuth + free/busy, slot scoring
  llm/                   Brain interface, Claude implementation, rules + templates
  plans/                 pure round rules, coordinator, per-group lock
  mock/                  /mock demo chat: fake group, seeded calendars, fast-forward clock
supabase/migrations      Postgres schema
test/                    node:test suites (no network, fake clock)
```

## Running locally

```bash
npm install
cp .env.example .env   # fill in what you have; blanks fall back to local stubs
npm run dev
```

`npm run dev` and `npm run mock` load `.env` if it exists, and variables already
set in your shell take precedence over it. `npm start` reads only the process
environment, so on a host set variables in its dashboard (or your
infrastructure config) instead of shipping a `.env`. Tests never load `.env`.

To run on Photon, follow [docs/testing-photon.md](docs/testing-photon.md).

With no keys at all, the bot runs fully offline. It uses an in-memory DB,
logs messages instead of sending them, parses requests with rules, and treats
everyone as having no calendar connected. To simulate a group chat:

```bash
curl -X POST localhost:3000/webhooks/sendblue -H 'content-type: application/json' -d '{"content":"@coral dinner next weekend","from_number":"+15550000001","to_number":"+15550000000","group_id":"g1","participants":["+15550000001","+15550000002"],"message_handle":"m1"}'
```

Tests: `npm test`. Type check: `npm run typecheck`.

## Mock group chat (local dev and demo backup)

An iMessage-style group chat in the browser, for when you don't want (or can't
get) real iMessage. It runs the real bot end to end, and only the phone is fake.

```bash
npm run mock          # same as npm run dev with MESSAGING_PROVIDERS=mock
open http://localhost:3000/mock
```

- **Group**: "Weekend Crew" with Maya, Jordan, Priya, Sam, and Theo
  (`+15550000001`–`5`). Pick who you're typing as from the avatar left of the
  text field. The bot is `+15550000000`.
- **Real coordinator**: each message goes straight to the coordinator, so
  @mentions, vote handling, and round logic all run for real. Provider-specific
  parsing and webhooks aren't involved.
- **Private threads**: the toggle under the chat header switches between the
  group and your private thread with the bot, as whoever you're typing as. A red
  badge counts new private messages. The **Private messages** panel lists every
  member's thread; click one to open it as that person.
- **Tapbacks and replies**: double-click, right-click, or long-press a bubble
  for thumbs up / thumbs down / question mark. Drag a bubble to the right (or
  choose **Reply**) to reply to it. Votes count only in the private thread: a
  tapback on the bot's message, or a "yes" / "no" / "maybe" reply.
- **Seeded calendars**: everyone has weekly free/busy (work hours, a class, a
  Saturday commitment). For `@coral dinner next weekend` the bot offers
  Saturday 6:00 PM, then Saturday 8:00 PM, then Sunday 7:00 PM, the dinner times
  everyone is free, one at a time. Turn all three down and no dinner-time slot is
  left, so the organizer picks from the closest options.
- **Fast-forward**: **+1 hour**, **+12 hours**, and **To deadline** move the
  scheduler's clock in 15-minute steps, so reminders (a day, 3 hours and 30 minutes before the deadline), deadlines,
  and new rounds fire in order. Reminders land in each person's private thread.
- **Reset** clears the group's plans, votes, messages, and the demo clock.

Mock mode always uses its own in-memory store (Supabase is ignored), so demo
data never reaches production. Claude is used if `ANTHROPIC_API_KEY` is set,
otherwise templates. The page follows the system light/dark setting.

Suggested demo script:

1. As Maya, send `@coral dinner next weekend` in the group. The bot says
   it's on it, and everyone gets Sat 6:00 PM in their private thread. Dinner is
   2 hours by default, so nobody is asked. (Send `@coral make it 3 hours` to
   see the length change: the group hears it and the time is replaced.)
2. Switch to Sam and open **Private with Coral**. Thumbs-down the time. An
   essential "no" starts round 2 right away, and everyone privately gets
   Sat 8:00–10:00 PM. It never re-offers a time and never goes outside dinner
   hours. (Sam can also type "no, I can't do Saturdays" instead, which ends the
   round and keeps Saturday out of the next one.)
3. As Maya, Jordan, Priya, and Sam, thumbs-up the round-2 time in each private
   thread. Theo stays quiet.
4. Hit **+12 hours** to show Theo's reminder, then **To deadline** to lock in
   Saturday 8 PM without him. The group gets the locked time, and Theo gets a
   private heads-up.

## Discord

A text channel or thread acts as the group chat, and everyone who can see the
channel joins the plan. Planning works the same as on iMessage: the bot DMs each
member the proposed time, people vote in that DM with 👍 / 👎 / ❓ reactions or
replies, and a "no" DMs everyone the next time. The channel only gets the
"On it!" message, the organizer's changes to the length, and the locked time. Calendar links and reminders are DMs too.

1. In the [Developer Portal](https://discord.com/developers/applications), create an
   application and add a bot. Under **Bot**, enable the **Message Content** and
   **Server Members** intents, and copy the token into `DISCORD_BOT_TOKEN`. The
   bot also subscribes to DM messages and DM reactions, which need no switch.
2. Under **Installation**, use Guild Install only. Invite it with:
   `https://discord.com/oauth2/authorize?client_id=<APP_ID>&permissions=68672&integration_type=0&scope=bot`
3. Set `BOT_NAME` to what people call the bot. Run `npm run dev`, then in a channel
   send `@YourBot dinner next weekend`.

Everyone needs **Allow direct messages from server members** on for that
server (it's on by default). If someone has it off, the bot can't send them the
time, so it tells the channel once and plans without them. Plans live in memory unless
Supabase is set up, so a restart loses them, and `npm run dev` restarts whenever
a file is saved.

## Adding a provider

The planning core only knows the contract in
[src/messaging/types.ts](src/messaging/types.ts), so a new network is one folder
plus one line. [src/messaging/providers/discord](src/messaging/providers/discord)
is the best one to copy.

1. **Create `src/messaging/providers/<name>/index.ts`** and export a
   `ProviderDefinition`:
   - `network`: the prefix for this network's addresses.
   - `isConfigured()`: whether its credentials are present. Read env vars in this
     folder, not in `config.ts`.
   - `create()`: connect and return a `Provider`, which holds `capabilities`, a
     `messenger`, and either `routes()` (webhooks) or `start()` (long-lived
     connections).
2. **Convert at the boundary.** Inbound, turn each event into an `InboundMessage`
   whose addresses are all prefixed, using `addressing(network)` from
   [address.ts](src/messaging/address.ts). Outbound, unwrap the address before
   calling the network's API. Return the sent message's id as `messageHandle`, or
   reactions can't be matched to an option.
3. **Register it** in `PROVIDERS` in
   [src/messaging/registry.ts](src/messaging/registry.ts), and add its env vars to
   `.env.example`.
4. **Test it.** Add a wire-format sample to `inboundSamples` in
   [test/providers.test.ts](test/providers.test.ts), so it has to meet the shared
   contract, and test its parsing in its own file.

Nothing else should change. If a provider seems to need an edit to the coordinator,
add a capability or a field on `InboundMessage` rather than checking which network
it is.

Check these before you start, since networks differ here and the core makes
assumptions about them:

- **Can the bot list group members?** Plans treat listed members as required, and
  people who appear later as optional. With no member list, only the organizer would
  be required, so their vote alone could lock the plan. That needs a new rule first.
- **Can the bot DM people first?** Voting happens in DMs, so this one matters
  most. A failed DM is handled (the group is told and that person is left out of
  the vote), but on a network where the bot can't start DMs, nobody can vote.
- **Do replies and reactions in a DM carry the original message's id?** Votes are
  matched to a time through it. Set `replyToHandle` or `reaction.targetHandle`,
  with `groupId: null`.
- **Do reactions reach the bot?** If not, set `capabilities.reactions` to `false`.
- **Are there sending limits?** Reminders go out on a timer, long after the last
  message from that person.

## Going live

1. **Supabase**: run `supabase/migrations/*.sql` in order, then set `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY`.
2. **Photon**: set `SPECTRUM_PROJECT_ID` / `SPECTRUM_PROJECT_SECRET`. Inbound uses the Spectrum stream by default (no public URL needed). Set `PHOTON_INBOUND=webhook` + `SPECTRUM_WEBHOOK_SECRET` to receive at `${PUBLIC_BASE_URL}/webhooks/photon` instead. On Free/Pro, register every participant under **Users** in the dashboard. Step by step: [docs/testing-photon.md](docs/testing-photon.md).
   *Alternative, Sendblue* (group messaging needs Sapphire or above): set the API key/secret and `SENDBLUE_FROM_NUMBER`, and point the receive webhook at `${PUBLIC_BASE_URL}/webhooks/sendblue?secret=${SENDBLUE_WEBHOOK_SECRET}`.
3. **Google**: create an OAuth client, add redirect URI `${PUBLIC_BASE_URL}/oauth/google/callback`, and add testers. An unverified app is fine for ≤100 users.
4. **Claude**: set `ANTHROPIC_API_KEY`. Calls use structured outputs, low effort, and server-side refusal fallback. Any failure falls back to rules/templates.
5. Set a strong `LINK_SECRET`.

## Privacy

- Only free/busy blocks are read, never event titles or details (the OAuth scope can't see them).
- In the group, the bot acts only on messages that @mention it. Votes, reminders, and the organizer's pick happen in each person's DM with the bot, so nobody's answer is visible to the group. A DM to it when you're not in a plan gets a short help reply.
- Preferences will be learned from how people respond, not from calendar contents.

## Open risks / next steps

- **Photon Pro uses a shared pool of lines.** Pro can't create groups, gets no group-change events, and only messages
  registered users. Photon doesn't document whether a pool line receives messages in a group a person creates, so
  [docs/testing-photon.md](docs/testing-photon.md) checks that first. Business (dedicated line) supports groups fully.
- **Sendblue reactions**: Photon delivers native reactions, but Sendblue doesn't document inbound reaction fields. We accept likely
  structured fields plus iMessage's `Liked "…"` text form, and yes / no / maybe replies always
  work. Confirm with a real webhook capture.
- **Scale**: the per-group lock, webhook dedupe, and scheduler are in-process. Running
  more than one instance needs a Postgres advisory lock and a single scheduler/queue.
- Roadmap: iMessage app extension, native app with actionable notifications, SMS
  fallback, places/activities, Outlook/iCloud calendars, preference learning.
