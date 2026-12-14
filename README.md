# Autobots Dev Office

A local prompt-driven "bot developer office" that turns short product requests into standalone HTML/CSS/JS prototypes.

## What it does

- Accepts natural-language build requests from the office UI.
- Routes work through specialist bots: DIRECTOR, ORACLE, FLOW, PIXEL, PRISM, FORGE, STYLER, CIRCUIT, REEL, SENTRY, SHIELD, SCRIBE, DEPLOY, and GITBOT.
- Generates a single-file app artifact under `builds/<project-id>/app/index.html`.
- Supports live preview, file editing, revisions, external project folders, GitHub push, and Firebase deploy helpers.
- Uses the local Devin CLI by default, with OpenAI-compatible and Ollama providers also supported.

## Requirements

- Node.js 18+
- Devin CLI signed in, or provider credentials configured via `.env`

## Run

Windows:

```bat
start-autobots.bat
```

Any platform:

```bash
npm start
```

Then open:

```text
http://127.0.0.1:8787
```

## Configuration

- `autobots.config.json` — per-bot model tiers and which bots are enabled.
- `.env.example` — copy to `.env` for provider/model overrides and optional GitHub/Firebase tokens.

Useful env vars:

```text
AUTOBOTS_PROVIDER=devin
DEVIN_MODEL=swe-2-flash-medium
DEVIN_FAST_MODEL=swe-2-flash-medium
PORT=8787
HEALING_ROUNDS=1
DEVIN_DIRECTOR_CHECKPOINTS=false
```

## Notes

- Generated projects are stored in `builds/` and ignored by git.
- Do not commit `.env` or tokens.
- For fastest builds, keep only core bots enabled; more bots improve polish but add model latency.
