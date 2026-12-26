# Krikbuzz Live

A real-time cricket match centre for phones. Fans watch a live scoreboard and a ball-by-ball feed, predict the runs in the next over, chat, and ask questions about the match. An always-running simulator drives a demo match with id `demo`.

- **Live app:** https://krikbuzz-live-voyw.onrender.com
- **Repository:** https://github.com/NaredlaRasaliReddy3/krikbuzz-live
- **Architecture:** see [ARCHITECTURE.md](ARCHITECTURE.md)

The app runs on a free hosting plan. If nobody has opened it for a while, the first request can take up to 50 seconds.

## Test logins

| Role  | Email                 | Password     |
|-------|-----------------------|--------------|
| Admin | admin@krikbuzz.test   | Admin@12345  |
| Fan   | fan@krikbuzz.test     | Fan@12345    |

You can also sign up on the home page. New accounts are always fans. Admin rights are given on the server to the emails listed in `ADMIN_EMAIL`.

## Feature status

| Item | Status | Notes |
|------|--------|-------|
| M1 Auth and roles | Done | Passwords hashed with bcrypt, signed JWT (7 days), roles enforced on the server |
| M2 Live feed | Done | Every ball stored with a sequence number; the scoreboard is calculated from stored balls, legal balls only |
| M3 Realtime | Done | WebSocket `/ws?matchId=&since=`; missed balls are replayed in order before live ones |
| M4 Predictions | Done | Locked once the over starts, one per fan per over, 10 / 3 / 0 points, live leaderboard |
| M5 Fan chat | Done | Realtime, 5 messages per 10 seconds, AI moderation returns HTTP 422 |
| M6 AI | Done | Commentary for every ball (never blocks the feed); "Ask the match" answers only from stored data |
| M7 Product quality | Done | Mobile-first layout, loading / empty / error states, labelled fields, visible keyboard focus |
| G1 Two instances with Redis | Not done | See the scaling notes in ARCHITECTURE.md |
| G2 AI innings summary | Not done | |
| Bonus: voice "Ask the match" | Done | Speak a question and hear the answer. Works in Chrome and Edge on desktop. On phones it needs microphone permission for the site and does not work inside in-app browsers. Typing always works |

## Tech stack

Node.js and Express 5, `ws` for WebSockets, PostgreSQL (Neon), plain HTML/CSS/JavaScript front end, Groq-hosted language models, hosted on Render.

## Run it locally

1. Install Node.js 20 or newer.
2. Use your **own** Postgres database for local work (a free Neon project is fine). Do not share the live database.
3. Install and configure:

```
npm install
copy .env.example .env      # on Mac or Linux: cp .env.example .env
```

4. Fill in `.env`:

| Variable | Meaning |
|----------|---------|
| `DATABASE_URL` | Postgres connection string |
| `JWT_SECRET` | Long random text used to sign tokens |
| `ADMIN_EMAIL` | Comma-separated emails that become admin when they sign up |
| `GROQ_API_KEY` | Groq key for the AI features (without it the app still works: the word filter and template commentary are used) |
| `RUN_SIMULATOR` | `true` to run the ball simulator (run it in only one instance) |

Optional: `PORT`, `KEEP_BALLS`, `KEEP_CHAT`, `COMMENTARY_RPM`, `COMMENTARY_DAILY`, and `MODERATION_MODELS`, `ASK_MODELS`, `COMMENTARY_MODELS` to change the AI models.

5. Start it and open http://localhost:3000:

```
npm start
```

## API

| Method and path | What it does |
|-----------------|--------------|
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup`, `POST /api/auth/login` | `{ token, user }`; use `Authorization: Bearer <token>` |
| `GET /api/matches` | List of matches with the current score |
| `GET /api/matches/:id/scoreboard` | Runs, wickets, overs and run rate per innings |
| `GET /api/matches/:id/balls?since=<seq>` | Every ball after `seq`, in order |
| `WS /ws?matchId=<id>&since=<seq>` | Replays missed balls, then sends live ones as `{ "type": "ball", "seq": n, ... }`. Also carries `chat` and `commentary` messages |
| `GET /api/matches/:id/predictions/next` | The next over that can be predicted |
| `POST /api/matches/:id/predictions` | `{ innings, over, bucket }`, bucket is `0-5`, `6-10` or `11+` |
| `GET /api/matches/:id/leaderboard` | Fans ranked by points |
| `GET /api/matches/:id/chat`, `POST /api/matches/:id/chat` | Recent messages / send `{ text }` |
| `POST /api/matches/:id/ask` | `{ question }` returns `{ answer }` |
| `POST /api/matches/:id/simulate` | Admin only. Makes 1 to 20 balls immediately |

## Tests

```
npm run test:unit        # scoring, word filter, AI commentary guard (6 tests)
npm run test:contract    # calls the live app like an outside client (14 tests)
```

The contract tests use the live link by default. Set `BASE_URL` to test another address. They create temporary `tester-` accounts, which `node scripts/cleanup-test-users.js` removes.

## AI usage log

### AI inside the app (Groq)

| Job | Models, in order of use | How it is kept honest |
|-----|--------------------------|------------------------|
| Chat moderation | `openai/gpt-oss-120b`, then `openai/gpt-oss-safeguard-20b` | A word filter runs first. If no AI model is available the message is allowed, so chat never stops |
| Ball commentary | `qwen/qwen3.8-27b`, then `allam-2-7b` | The model sees one ball's facts only. The server rejects lines with unknown numbers, outside facts, wrong roles or a wrong wicket, and uses a template line instead. The feed never waits for the AI |
| Ask the match | `openai/gpt-oss-20b`, then `openai/gpt-oss-120b` | The model only picks a question type. The answer is built from a SQL query on stored balls. Unknown players and predictions are refused |

### AI tools used to build this project

I used Claude (Anthropic's chat assistant) as a coding guide while building this project. I reviewed the code it suggested, tested it myself on the live app, and can explain every part of it.

## Known limits and trade-offs

- The free Groq plan allows 10 requests per minute and 100 per day for each model. Commentary uses a small budget, and only while fans are watching. Otherwise it uses template lines.
- The simulator keeps about the last 2,000 balls (roughly 80 minutes) and deletes older ones, so the database does not fill up. A fan who was offline for longer gets only the balls that still exist.
- The demo match loops forever, so the innings counter keeps rising. The screen shows it as innings 1 or 2.
- One server holds all WebSocket connections. The scaling notes are in ARCHITECTURE.md.

## Project layout

```
server/     API, WebSocket hub, simulator, AI, cleanup
public/     the fan screen (index.html, app.js, style.css)
tests/      unit and contract tests
scripts/    helper scripts
```