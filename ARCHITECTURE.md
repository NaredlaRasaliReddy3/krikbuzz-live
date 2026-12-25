# Architecture

Krikbuzz Live is one Node.js service that serves the web page, the REST API and the WebSocket hub. It stores everything in PostgreSQL and calls Groq-hosted language models for the AI features.

## Diagram

```mermaid
flowchart LR
  Fan["Fan's phone<br/>(browser)"]
  subgraph Server["Node.js service on Render"]
    Static["Static files<br/>public/"]
    API["REST API<br/>auth, matches, predictions,<br/>chat, ask, simulate"]
    Hub["WebSocket hub<br/>/ws"]
    Sim["Ball simulator<br/>(demo match)"]
    Score["Prediction scorer"]
    Comm["Commentary worker"]
    Clean["Cleanup job"]
  end
  DB[("PostgreSQL<br/>Neon")]
  LLM["Groq models<br/>(moderation, commentary, ask)"]

  Fan -->|"HTTPS"| Static
  Fan -->|"HTTPS + Bearer token"| API
  Fan <-->|"WebSocket, since=seq"| Hub
  API --> DB
  API -->|"moderation, question routing"| LLM
  Sim -->|"1. save ball with next seq"| DB
  Sim -->|"2. announce ball"| Hub
  Sim --> Score
  Sim --> Comm
  Score --> DB
  Comm --> DB
  Comm -->|"one line per ball"| LLM
  Comm -->|"commentary message"| Hub
  Clean --> DB
```

## Data model

| Table | Important columns | Purpose |
|-------|-------------------|---------|
| `users` | `email` (unique), `password_hash`, `name`, `role` (`fan` or `admin`) | Accounts. Roles are decided on the server |
| `matches` | `id` (text, `demo` for the demo match), team names, `status` | One row per match |
| `balls` | `match_id`, `seq`, `innings`, `over`, `ball`, `batter`, `bowler`, `runs`, `batter_runs`, `extra`, `legal`, `is_wicket`, `wicket_type`, `commentary` | Every delivery. `UNIQUE (match_id, seq)` means a sequence number can never repeat |
| `predictions` | `match_id`, `user_id`, `innings`, `over`, `bucket`, `scored`, `actual_runs`, `points` | `UNIQUE (match_id, user_id, innings, over)` allows one prediction per fan per over |
| `chat_messages` | `match_id`, `user_id`, `text`, `created_at` | Fan chat history |

The scoreboard is **calculated from the stored balls each time** (a `SUM` and `COUNT` query) and is never kept as a separate counter, so it cannot drift from the data. Overs, run rate and the legal-ball count use only deliveries where `legal = true`, so wides and no-balls do not advance the over.

## How the main flows work

### 1. A ball reaches every fan
1. The simulator makes a delivery every 2.5 seconds, takes the next `seq`, and inserts it into `balls`.
2. After the insert succeeds, it calls its listeners. The hub sends the ball to every connected fan of that match. Sending happens right after saving and is never delayed by the AI.
3. The same ball also goes to the prediction scorer and to the commentary worker.

A single queue (`serial`) makes the timer and the admin `simulate` endpoint take turns, so two writers cannot use the same `seq`.

### 2. A reconnecting fan catches up without missing a ball
The fan connects to `/ws?matchId=demo&since=<last seq seen>`. The hub:

1. adds the fan to the match room first, so no live ball is missed;
2. reads every ball with `seq > since` from the database, in order, and sends them;
3. holds any live ball that arrives during that replay in a queue, and sends the queue after the replay;
4. remembers the last `seq` it sent and skips anything at or below it, so a ball is never sent twice.

The browser reconnects every 2 seconds with its latest `seq`. The server pings every 30 seconds and closes dead connections.

### 3. Predictions
- Before each over, a fan picks `0-5`, `6-10` or `11+` runs.
- **Locking:** the insert only happens if no ball of that over exists yet (`WHERE NOT EXISTS`), checked inside the same SQL statement, so there is no gap between "check" and "save".
- **One per over:** the database unique constraint rejects a second try (HTTP 409).
- **Scoring:** after the over has 6 legal balls, or later play has started, the scorer gives 10 points for the right bucket, 3 for the neighbouring bucket and 0 otherwise. The update has `AND NOT scored`, so a prediction can never be scored twice.

### 4. Chat
Checks run in this order: valid text, then the rate limit (5 messages per 10 seconds per user, HTTP 429), then moderation, then save and broadcast.
Rate limiting comes before moderation so that spam cannot use up the AI budget. Moderation is a word filter first, then an AI model. Abusive messages get HTTP 422. If no AI model is available, the message is allowed, so chat keeps working and the word filter still applies.

### 5. AI that cannot invent facts
**Commentary (per ball)**
- The model receives one ball's facts as plain sentences ("Batter: ..., Bowler: ..., Result: ...") and never the over number or the score.
- The server checks the reply before using it. It is rejected if it contains a number not in the data, words that need outside knowledge (duck, century, record and similar), shot directions, a bowler hitting a shot, a batter bowling, runs or a wicket that disagree with the data, or no player name.
- A rejected or missing line is replaced by a template line built from the ball data, so every ball always gets commentary.
- Commentary is saved in `balls.commentary` and sent as a separate `commentary` message. It runs in the background and the live feed never waits for it.

**Ask the match**
1. Simple rules recognise the common questions (top scorer, score, wickets, a named player and so on).
2. If no rule fits, a model only chooses one question type from a fixed list. It never writes the answer.
3. The server runs a SQL query on the stored balls and builds the sentence from the result, so every number in an answer comes from the database.
4. Predictions, other matches, opinions and people who are not in the data are refused with a clear message.

### 6. Model choice and limits
Each Groq model on the free plan allows 10 requests per minute and 100 per day. `llm.js` keeps a list of models for each job and moves to the next model when one is rate limited or fails. If every model is busy, moderation falls back to the word filter and commentary falls back to the template line. Commentary also uses a small budget and only runs while at least one fan is connected.

## Security
- Passwords are hashed with bcrypt. Tokens are signed JWTs that expire after 7 days.
- The role is read from the signed token on the server. A signup request cannot set a role. `ADMIN_EMAIL` lists the emails that become admin.
- `POST /api/matches/:id/simulate` checks login (401), then role (403).
- All database queries are parameterised. Text from fans is put on the page with `textContent`, so it cannot inject HTML.
- Secrets live only in environment variables. The repository contains `.env.example` with placeholders.

## Trade-offs and decisions

| Decision | Why | Cost |
|----------|-----|------|
| Calculate the score from stored balls | Always correct, replay-safe | One aggregate query per refresh |
| Keep only about the last 2,000 balls | The demo match runs forever, so the free database would fill up and queries would slow down | Statistics cover about 80 minutes, and a fan offline for longer misses older balls |
| One service for web, API and WebSocket | One link, one deploy, simple | Everything scales together |
| Plain HTML, CSS and JavaScript front end | No build step, fast to load, easy to deploy | Less structure than a framework for a large app |
| AI chooses a question type, SQL gives the answer | Numbers cannot be invented | Only the supported question types can be answered |
| Moderation and commentary fail safe | Chat and the feed never stop if the AI is down | An abusive message in a rare language can pass when no AI is available |
| Rate limits kept in memory | Simple | They reset on restart and are not shared between instances |
| Free hosting | No cost | The service sleeps when idle. A monitor pings `/api/health` every 5 minutes to keep it awake |

## What breaks first at 100,000 fans

1. **The refresh requests after each ball.** At the moment, each browser fetches the scoreboard, next over and leaderboard whenever a ball arrives. With 100,000 fans, that is about 300,000 requests every 2.5 seconds, and they all hit Postgres. This would break first. The fix is to send the new score inside the ball message and to cache the leaderboard for a second or two, so the database sees one query per ball and not one per fan.
2. **One process holds every connection.** A single Node process cannot hold and write to 100,000 sockets. The fix is several hub instances behind a load balancer, joined by Redis pub/sub. The simulator publishes each ball to a Redis channel and every instance sends it to its own fans. Chat messages and rate limits would also move to Redis. (This is the G1 item and is **not built**.)
3. **Replay storms.** If a network outage ends for many fans at once, they all replay from the database together. Cap the replay size, serve recent balls from an in-memory buffer or Redis, and add jitter to the reconnect timer.
4. **Database connections.** The pool is small and Neon's free plan is limited. Use a connection pooler and read replicas for the read-heavy endpoints.
5. **AI budget.** The free tier gives a few hundred requests a day. At this scale, commentary would need a paid plan or a cheaper batch design, such as one line per over.

## Known limits
- Only the `demo` match is simulated, and the innings counter keeps rising because the match loops. The screen shows it as innings 1 or 2.
- Not built: Redis and a second instance (G1), AI innings summary (G2), push notifications, offline PWA and voice.
- Rate limits and caches are per process.