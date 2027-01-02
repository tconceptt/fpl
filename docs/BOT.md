# Telegram bot

The bot answers commands in the league group and sends at most five messages on its own: a deadline reminder inside the last 30 minutes, its own team once the deadline has passed, a recap at the final whistle of the last fixture, the manager of the month right after the recap of a month's last gameweek, and — only if anything differs — a list of score changes, with the players behind them, once FPL has finalised the gameweek (auto-subs, bonus or dubious-goals corrections). Everything else is on command.

A gameweek counts the moment its last match is played, not when FPL flips `data_checked` (which can be a day later): until then scores come from live data with auto-subs and the vice-captain swap applied on our side, and the tick keeps a copy of those provisional scores to compare against FPL's final figures. Times are East Africa Time with a 12-hour clock.

## Commands

| Command | Reply |
|---|---|
| `/table` | The table with movement arrows, gameweek net points and totals |
| `/gw` | Leader, struggler, most captained, chips played this gameweek |
| `/h2h` | This week's matchups with live scores, and the top of the H2H table |
| `/chips` | Chips remaining per manager for the current half |
| `/transfers` | This week's transfer feed with points gained and hits |
| `/recap [gw]` | The recap for a gameweek, default the current one once its last match has been played |
| `/winners` | Managers who have won a gameweek: how many and which ones, most wins first |
| `/prizes` | Manager of the month for every finished month, and the chip master leaderboard with each chip's points |
| `/deadline` | The next deadline in EAT, with time remaining |
| `/preview` | The coming gameweek: a short written preview, the H2H fixtures, form, and unused chips that expire at the deadline |
| `/botteam` | The bot's own team: points, captain, chip, transfers, why it picked them, and its place since it joined |
| `/ask [question]` | An answer to any question about the league or the Premier League, live scores included, or advice about the gameweeks to come |
| A reply to any of the bot's messages, or a mention of it | A short reply in the group's own tone, with no command needed |
| `/roast [name]` | A roast of that manager (`me` works too); with no name, whoever scored lowest in the latest finished gameweek |
| `/iam [name]` | Links your Telegram account to your FPL team, once, so "my team" works; with no name, says who the bot thinks you are |
| `/thisis [name]` | For group admins, as a reply to someone's message: links that person |
| `/who` | Which managers are linked to a Telegram account, and who is missing |
| `/help` | This list |

## When FPL is down

FPL goes down for an hour or so after most deadlines, and some nights. The cache keeps the last copy of everything it fetched for a week past its normal lifetime, and the bot's replies fall back to it when FPL returns an error or takes more than five seconds (`withOldCopies` in `lib/fpl/old-copies.ts`, used by `handleBotCommand`).

- Commands with figures end with a line saying FPL is down and when the data is from. Replies to `/ask` and chat mention it only when the answer depends on something that may have changed.
- The bot's own team needs nothing from FPL but its points: names, clubs and the deadline are saved with it. Without points, or before FPL opens the gameweek, `/botteam` and questions about it show the picks alone.
- When the league can't be loaded at all, `/ask` and chat still answer small talk and questions about the bot's own team, and say FPL is down for anything else.
- The tick and the website never use old copies, so no recap, award or final score can come from one. Nothing the bot works out from old data is saved.
- Something FPL was never asked for in the past week still can't be answered.

## AI features

`/ask`, `/roast`, the written part of `/preview` and the recap itself are written by Claude. They need `ANTHROPIC_API_KEY` on Vercel. Without it `/ask` and `/roast` say they are switched off, and everything else works as before.

- **Numbers come from code.** `services/ai-facts.ts` works out every figure first. `services/ai-writer.ts` rejects text containing a number that isn't in those facts, asks once for a rewrite, and otherwise leaves the text out. `/ask` calls read-only tools over the same services as the commands (`services/ai-ask.ts`), but its answers are not checked this way.
- **One recap or the other.** The match report replaces the usual list of results, to keep the message short. Code checks that it names the week's winners and Qitawrari with their points. It gets up to about 40 seconds of the tick; if it fails, the usual recap is sent. A gameweek still in play always gets the usual recap, and so does the card on the gameweek page. It is saved as `story:{gw}`, so `/recap` shows the same text, and deleted when FPL's final scores differ.
- **Unclear names.** A name that fits two or three managers gets an answer for each. One that fits nobody exactly (a misspelling, or an Amharic name in English letters) is matched to the closest manager, and the reply says who it assumed. Closeness is worked out in code, by comparing how the names sound (`services/names.ts`), never by the model. A name that isn't close to anyone gets "no such manager". For `/roast`, more than three matches gets a "which one?".
- **Who is asking.** `services/people.ts` keeps which FPL team each Telegram account belongs to (`bot:v1:people` in Redis, by user id, kept 300 days), so "who should I captain?" is answered for that person's own team. Telegram doesn't let a bot list a group's members, so people link themselves with `/iam`, or an admin replies to one of their messages with `/thisis`. Until then the bot guesses from the Telegram name if it fits exactly one unlinked manager, and says that it is guessing. A team that is already linked can only be moved by an admin. Tagging a linked person, or mentioning the bot in a reply to them, also tells it who is meant, and so does the name a linked person uses on Telegram, which matters for managers who play under a joke name. FPL ids change every season, so everyone links again each August.
- **Replies without a command.** Any reply in words to one of the bot's messages, and any mention, is answered as chat: usually a sentence or two, using the same tools and facts as `/ask` (`CHAT_STYLE` in `services/ai-ask.ts`). Trolling gets trolling back, on any subject. The prompt is short on purpose: Opus is funnier when it isn't told how to be funny, so add rules about facts and limits, not about jokes. Looks, family, religion, ethnicity, money and the like stay off limits (`CHAT_LIMITS`). Emoji on their own are ignored. These count towards the limits below.
- **Chat history.** Telegram gives bots no way to look back, so the webhook saves every group message as it arrives and `sendMessage` saves the bot's own (`lib/chat-log.ts`), in one Redis sorted set per month, `bot:v1:chat:{yyyy-mm}`, kept for 400 days and cut at 1,000 characters. Photos, stickers and voice messages are saved as a label such as `[photo]`. The last 40 come with every `/ask` and chat reply, and the `read_chat` tool searches the rest by words, person and dates, or reads what was said around one message (`services/chat-history.ts`). A word matches names and Amharic in English letters by sound. Edits aren't picked up, and a message deleted in Telegram stays here until it expires. This needs privacy mode off (step 1 of the setup); while it is on, the bot logs a warning the first time it is mentioned.
- **Older chat.** To add messages from before the bot was listening, or to fill a gap, export the group from Telegram Desktop (group menu, Export chat history, JSON, no media) and run `npx tsx --env-file=.env.local scripts/import-chat.ts <result.json> [bot's user id]`. It writes to the Redis in `.env.local`. Running it twice, or over messages the webhook already saved, does no harm.
- **Group memory.** What a regular would know: who supports whom, nicknames, running jokes, feuds and takes on the record. It comes with every chat reply and `/ask`, and lives in `bot:v1:group-memory` (`services/group-memory.ts`). To change it, `npx tsx --env-file=.env.local scripts/group-memory.ts pull ../group-memory.md`, edit, then `push` the same file; a push is live at once. Each line at the top is a Telegram id, an FPL entry (or `-`) and what the group calls them; the entry changes every August. Write facts in it, not instructions on how to joke, and quote people exactly. Nothing updates it automatically.
- **Keep the chat out of this repository.** It is public. Chat exports and the group memory stay outside it, and tests use made-up messages.
- **The real Premier League.** `services/premier-league.ts` gives the clubs' table and every match with its score, minute, scorers, assists, red cards and missed penalties. It reads FPL's match list, kept for a minute, and works the table out from the results, because the club positions FPL publishes wait for the round to end. A match being played counts as it stands. It knows nothing of goal times, points deductions, the cups or Europe, and the assists are FPL's own.
- **Captains.** `services/captains.ts` lists every manager's captain for every settled gameweek. The finished list is saved for six hours, so only the first question after that is slow.
- **Advice.** `services/advice.ts` puts together the season's fixtures, FPL's player statistics, predicted points, who owns whom in the league, and affordable transfers for one manager. A *differential* is a player at most two managers here own and under 25% of FPL does. The bot backs one when the prediction is close to the popular pick.
- **Predicted points.** `services/predictions.ts` averages two public models for the next gameweek: [Onside](https://onsidearena.com/data) (CC BY 4.0) and [FPL Cat](https://fplcat.com/developers) (free with credit, which `/help` gives). FPL's own `ep_next` isn't used: it came last on [FPL Bench](https://www.fplbench.com). If one source fails the other is used alone, and with neither the bot argues from fixtures and form. Nothing free covers later gameweeks, so the bot never gives predicted points for those. Only the public files are downloaded; nothing about the league is sent.
- **Score changes.** FPL keeps only final scores. At the final whistle the tick saves every team's players and points (`record:{gw}`), and once FPL has reviewed the gameweek `services/score-changes.ts` compares them. The differences go in the score-change message and are kept as `changes:{gw}` for `/ask`. The GW18 review happened before this existed, so its changes are written in the code.
- **Maker.** `botCreator` in `config/league.ts` is who made the bot and the title it praises him under. In `/ask` and replies it gives him the title and some grand praise whenever he comes up, with his real scores. `/roast` on him gets a tribute instead (`TRIBUTE_VOICE`). Recaps and previews treat him like everyone else. He is always "he"; the bot doesn't know anyone else's gender, so it uses names or "they".
- **Tone.** Everywhere but `/roast` and chat: plain reporting, with a joke only when the facts are funny by themselves. The rules are in `VOICE` and `TASKS` in `services/ai-writer.ts`, and in the system prompt in `services/ai-ask.ts`.
- **Roasts.** `/roast` has its own voice, `ROAST_VOICE` in `services/ai-writer.ts`: one quick joke of 10 to 25 words, brutal and crude on purpose, with swearing allowed and no numbers. Slurs, sexual jokes and anything personal are not allowed. The decisions must be true, and only a manager's FPL judgement is a target. The last four roasts of each manager are saved, so the next one uses a different joke.
- **Chances.** For questions like "who can catch the leader", `/ask` uses `buildRaceFacts`: the gap now, a rough gap once the current gameweek ends, form, and the chips each manager can still play in time.
- **Models.** Claude Opus 5.6 writes, Claude Haiku 5.5 answers `/ask` (`lib/ai.ts`). Replies without a command use Opus too, which is wittier but costs about 2 cents each when the chat is busy and a few times that after a quiet spell or a search of the archive, until half the month's budget is spent; after that they use Haiku.
- **Limits.** 30 AI requests per person and 200 for the group per day, and a monthly spending limit of $40 (`AI_MONTHLY_BUDGET_USD` changes it). The last $0.50 is kept for recaps. See `lib/ai-usage.ts`. The limit is the bot's own estimate, checked before each request, so set a spend limit in the Claude Console too.
- **Privacy.** Every `/ask` and chat reply sends Anthropic the question, the message it replies to, which FPL managers are asking and being replied to, and the group's last 40 messages, or more if the bot looks further back. The group memory goes with them. People linked with `/iam` appear in them under their FPL name, the rest under their Telegram first name. Members listed in the group memory appear under what the group calls them. Telegram ids and usernames are not sent, except a username someone types in a message. Nothing is sent when nobody calls the bot. `/help` tells the group that the bot remembers the chat. Linked accounts' Telegram names and ids are stored in Redis. League data (names, team names, scores) is.

## The bot's own team

The bot runs a team of its own, Shapata (`botTeam` in `config/league.ts`), from GW19 of 26/27. It lives only in this app: FPL's terms allow one registration per person and no automated access, so there is no FPL account behind it. It is a guest. It never enters the league snapshot, so prizes, records, ownership and the H2H are untouched.

- **Rules.** £100.0m for the first squad, at most three players per club, one free transfer a week saved up to five, 4 points for each extra one, half the profit on a sale, and each chip once per half of the season. The first team can't use a Wildcard or Free Hit.
- **Picking.** In the last hour before a deadline the tick works out the best legal plans (`services/bot-team-plan.ts`): mostly published predictions for the coming gameweek, and the app's own forecast for the five after it. It buys at most one player from any club in the bottom half on underlying numbers. Claude picks one of them and the captain, and writes the reason. Without Claude the best-rated plan is used. If no tick gets through before the deadline, last week's team plays on.
- **Forecast.** `services/underlying.ts` turns FPL's match-by-match stats into expected points per match: minutes and starts (recent ones count most), expected goals and assists (penalties included), defensive contributions, saves and bonus, against the expected goals each opponent makes and allows. On GW8–18 of 2026/27 its forecasts correlated 0.37 with actual points over four gameweeks, against 0.31 for points per match and fixture difficulty. It can't see a new penalty taker, a transfer's new role or an injury after the coming gameweek.
- **Chips.** Code decides when a chip may be played: its gain has to clear a bar that drops over the last six gameweeks of each half.
- **Secrecy.** The team is saved before the deadline and shown only after it: on request as soon as the deadline passes, and in the group, on `/bot` and under the league table once FPL opens the gameweek.
- **Scoring.** Live points with the same auto-subs as everyone else, stored for good once FPL finalises the gameweek.
- **State.** One Redis document a season, `bot:v1:team:2026` for 26/27. If it is lost the bot stops playing rather than starting a new team by itself. `decideBotTeam(new Date(), 60_000, true)` picks a first team.

## One-time setup

1. **Create the bot.** Message `@BotFather`, `/newbot`, and keep the token. Then `/setprivacy`, pick the bot, choose **Disable** so it sees the whole conversation. If the bot is already in the group, remove it and add it again: the setting only takes effect when it joins. Making it a group admin works too. Optionally `/setcommands` with the list above so they autocomplete.
2. **Add the bot to the league group.** Get the group's chat id by sending any message in the group and reading `result[].message.chat.id` from:

   ```bash
   curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getUpdates" | jq '.result[].message.chat'
   ```

   Group ids are negative, e.g. `-1001234567890`.
3. **Set the Vercel environment variables** on the production environment only. Preview deployments must not have a webhook registered.

   | Name | Value |
   |---|---|
   | `TELEGRAM_BOT_TOKEN` | from BotFather |
   | `TELEGRAM_CHAT_ID` | the group id above |
   | `TELEGRAM_WEBHOOK_SECRET` | any long random string, e.g. `openssl rand -hex 32` |
   | `CRON_SECRET` | another random string |
   | `ANTHROPIC_API_KEY` | optional, for the AI features: a key from the Claude Console |
   | `AI_MONTHLY_BUDGET_USD` | optional, default 40 |

   `KV_REST_API_URL` and `KV_REST_API_TOKEN` are already set by the Upstash integration; the bot's once-only state lives there.
4. **Register the webhook** against the production URL:

   ```bash
   curl -s "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d "url=https://<your-app>.vercel.app/api/telegram/webhook" \
     -d "secret_token=$TELEGRAM_WEBHOOK_SECRET" \
     -d "allowed_updates[]=message"
   ```

   Check it with `getWebhookInfo`. Send `/table` in the group; the reply should arrive in a couple of seconds.
5. **Schedule the tick.** In the GitHub repository settings add the secret `CRON_SECRET` (same value as on Vercel) and the variable `APP_URL` (e.g. `https://<your-app>.vercel.app`). `.github/workflows/tick.yml` runs every five minutes and calls `/api/cron/tick`. Run it once by hand from the Actions tab and confirm the response is `{"reminder":"not-due","recap":"not-due","monthAward":"not-due", ...}` on a quiet day.

## How the scheduled messages work

`/api/cron/tick` reads the cached bootstrap and the current gameweek's fixtures, then:

- **Reminder** fires once when the next `deadline_time` is 30 minutes or less away. The Redis key `reminder:{gw}` is set with `SET NX` before sending, so overlapping ticks cannot both send. It is never sent late: a tick that arrives after the deadline skips it. Because GitHub only runs the schedule every few hours, `tick.yml` also reads the next deadline from FPL and, when it is under about five and a half hours away, sleeps until 25 minutes before it and calls the tick again, so the window is never missed even if cron-job.org is down.
- **Announcement** is a one-off message queued with `queueAnnouncement` (`services/announcement.ts`). The next tick sends it once; it is dropped if its `expiresAt` has passed.
- **Recap** fires once when every fixture in the current event has `finished_provisional: true` and FPL has not yet marked the gameweek `data_checked`. Bonus is provisional at that point, and the message says so. A postponed fixture is moved out of the event by FPL, so it does not hold the recap back. If a send fails the claim is released and the next tick retries.

- **Mid-season prize.** The recap of gameweek 19 opens by congratulating the league leader on the 10,000 birr prize (or names everyone tied at the top). If FPL's final scores change the leader, the score-change message says who the prize goes to instead. The gameweek and amount are `midseasonPrize` in `config/league.ts`; set it each season, or to `null`.
- **Manager of the month** fires once per month, right after the recap, when the current event is the last gameweek whose deadline falls in its EAT calendar month and it has settled (every fixture played, or FPL has checked it). The claim is `month:{yyyy-mm}`. Unlike the recap it is not dropped when the final-whistle tick is missed: it stays due until it is claimed or the next gameweek becomes current, so it is also sent for a month that had already ended when the tick was first deployed.

The usual recap text comes from `services/recap.ts`, a pure function of the league snapshot. The same text is shown as a card on the gameweek page. The month award comes from `services/prizes.ts`, the same computation behind `/prizes`.

## Local testing

The webhook answers `{"ok":true}` straight away and sends the reply afterwards, so look for the reply in Telegram or the server log, not in the response.

Without Telegram variables the tick route returns 503 and the webhook 401, and the once-only claims fall back to memory. To exercise a command locally without Telegram, call the formatters directly in a test, or POST a fake update:

```bash
curl -s -X POST http://localhost:3000/api/telegram/webhook \
  -H "X-Telegram-Bot-Api-Secret-Token: $TELEGRAM_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"message":{"message_id":1,"text":"/table","chat":{"id":'"$TELEGRAM_CHAT_ID"',"type":"supergroup"}}}'
```
