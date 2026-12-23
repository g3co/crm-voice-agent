# CRM voice agent

A voice guide that operates a real CRM in front of you. You talk to it in English. It opens [EspoCRM's public demo](https://demo.us.espocrm.com/) in a real browser, creates a contact step by step, and you watch every click live. You can interrupt it, correct it or ask a question at any moment.

It works only through the CRM's user interface, not its API.

Decisions, measurements and known weaknesses are in the [technical notes (PDF)](docs/technical-notes.pdf).

## How it works

```
 your browser                     server (Node.js, TypeScript)
┌──────────────┐  microphone   ┌──────────────────────────────────────────┐
│ public/      │ ────────────► │ voice.ts    speech to text (ElevenLabs)  │
│              │               │     │                                    │
│ live picture │               │ agent.ts    Claude chooses the next tool │
│ of the CRM,  │               │     │                                    │
│ transcript   │ ◄──────────── │ crm.ts      Playwright clicks and types, │
│              │ voice+picture │             then reads the page back     │──► EspoCRM
└──────────────┘               └──────────────────────────────────────────┘
```

| File | What it does |
|---|---|
| `src/crm.ts` | Browser actions. Each one reads the page afterwards and returns what is really there |
| `src/agent.ts` | The prompt, the tools, the dialogue loop and the rules the model cannot break |
| `src/voice.ts` | Streaming speech recognition and synthesis |
| `src/session.ts` | One visitor: private browser, conversation, interruptions, live picture |
| `src/server.ts`, `src/budget.ts` | Access code, session limits, daily spending limit |
| `src/journal.ts` | Everything heard, decided, done and said, with timings |
| `public/` | The page: microphone, audio, picture, transcript |

## Rules enforced in code, not in the prompt

- **No save without consent.** The save tool refuses unless the current values were read from the form and the user has spoken since. Any change to the form cancels an earlier "yes".
- **No early success.** A sentence claiming the contact is saved is held back until the saved record has been opened and compared with the form. The model is then asked to say it differently. This check matches wording, so an unusual phrase could get past it.
- **No guessing about the screen.** If the page does not confirm an action, the agent is told so.
- **No silence.** If a sound without words cuts the agent off, it goes on by itself. If the CRM page crashes, it says so and reconnects.

## Run it locally

You need Node.js 24, an [Anthropic API key](https://platform.claude.com/) and an [ElevenLabs API key](https://elevenlabs.io/) with access to Text to Speech and Speech to Text.

```sh
cp .env.example .env        # then fill in the two keys
npm install && npx playwright install chromium && npm start
```

Open http://localhost:3000 in Chrome, preferably with headphones. Without an access code the server accepts connections only from your own computer.

| Variable | Needed | Meaning |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Dialogue |
| `ELEVENLABS_API_KEY` | yes | Speech recognition and synthesis |
| `ACCESS_CODE` | on a public server | Visitors open `https://<DOMAIN>/?k=<ACCESS_CODE>` |
| `DOMAIN` | with Docker Compose | Used to get the HTTPS certificate |
| `DAILY_BUDGET_USD` | no, default 5 | New sessions stop when the estimated spending for the day reaches it |

## Deploy

On a server with Docker, 2 CPUs and 2 GB of memory, with a domain pointing to it and all five variables in `.env`:

```sh
docker compose up -d --build
```

Caddy gets the HTTPS certificate. Up to 3 visitors can talk at once. A session lasts up to 15 minutes and closes after 10 idle minutes.

## Tests

The tests run against the live EspoCRM demo and create contacts described as "Created by a demo voice agent". They never edit or delete other records.

```sh
npm test                  # everything below except acceptance
npm run test:crm          # browser actions, no model
npm run test:agent        # text dialogues: create, correct, refuse, recover
npm run test:cases        # 14 attempts to confuse the agent
npm run test:voice        # real speech both ways, with interruptions
npm run test:server       # access code, budget, log masking

DEMO_URL='wss://host/session?k=...' RUNS=10 npm run test:acceptance   # a deployed demo
```

All but `test:crm` need the keys in `.env` and cost a few cents.

## Keys and private data

- Keys are read from the environment by the server and are never sent to the page.
- A pre-commit hook blocks `.env` files, key-like text and the exact values of your keys. Turn it on with `git config core.hooksPath .githooks`. `npm run check-secrets` checks the whole history.
- Session logs mask emails and phone numbers written in digits. Names stay in the logs.
- The CRM is a shared public demo that anyone can read, so use made-up details.
