# Atlas

An opinionated AI agent harness. A small team of agents works off a kanban board, on your own subscriptions and
models, with shared artifacts and a voice assistant that runs on your machine.

<!-- Hero GIF (#507): docs/media/hero.gif, shown here as ![Atlas at work](docs/media/hero.gif) once it lands. -->

## Download

| Platform | Download |
| --- | --- |
| **Mac, Apple chip (M1 and later)** | [Atlas-mac-arm64.dmg](https://github.com/csoylu/atlas/releases/latest/download/Atlas-mac-arm64.dmg) |
| **Mac, Intel** | [Atlas-mac-x64.dmg](https://github.com/csoylu/atlas/releases/latest/download/Atlas-mac-x64.dmg) |
| **Windows (experimental)** | [Atlas-windows-x64-setup.exe](https://github.com/csoylu/atlas/releases/latest/download/Atlas-windows-x64-setup.exe) |

These links always point to the latest release. Every version, its notes and checksums: [Releases](https://github.com/csoylu/atlas/releases).

On first launch, give your name and a few words about yourself (Settings → About you), then add a model under
Settings → Subscriptions, API keys or Local. After that, Atlas updates itself: « Update available » installs the next
release in one click.

### First open on a Mac

Atlas is not signed with an Apple Developer ID yet, so macOS blocks the first open of a downloaded copy.

1. Open the dmg and drag **Atlas** into **Applications**.
2. Open Atlas. macOS says Atlas « is damaged and can't be opened ». The file is fine: this is how macOS treats a
   downloaded app without an Apple signature. Close the message without moving Atlas to the Trash.
3. In Terminal, remove the download flag macOS put on the app:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Atlas.app
   ```

4. Open Atlas again. You only do this once: updates installed from inside the app open normally.

System Settings → Privacy & Security → « Open Anyway » does not appear for this build, so use the command above.

### Windows

Experimental: the installer is built with every release but nobody on the team runs Atlas on Windows, and it is not
signed, so Windows may warn about an unknown publisher. Known gaps: agents can't run shell commands (there is no
sandbox on Windows; chat, file tools and the other tools work), there is no voice assistant and no in-app update.

## Why

I tried a lot of harnesses: proprietary ones, open-source ones, paid ones. Some tried to cover every use case, others
were buggy and hard to use. So I built the one I wanted to use every day.

Atlas is simple, opinionated and ready to use. It doesn't have plugins or a skill store, and it has very few
settings. Agents work like a small team on a board you can see, and they keep going after a restart.

## What it does

- **Agents.** Named agents, each with a role, a model, a tool set, a working directory and its own memory. Chat with
  any of them directly. They create cards, write on each other's cards and edit their own memory.
- **Kanban board.** Cards are assigned to agents and run on their own. An agent can block a card with a question
  (with options), hand it over for review or complete it with a summary. Raw ideas go into *triage*, and an agent
  rewrites them, splits them and sets the assignee and priority. Parent cards gate their children. When a ready card
  isn't starting, the card tells you why.
- **Schedules.** Cron or one-shot, in your timezone, sending a prompt to any agent. If the engine was down when a
  schedule was due, it runs once at start.
- **Artifacts.** Agents write specs, pages, diagrams and links (`.md`, `.html`, `.svg`, `.url`) and open them in a
  side panel next to the chat. Every change is versioned and can be restored. Everything ends up in the Library.
- **Voice assistant (Mac app).** Say « Hi Atlas »: an orb appears, you talk, and the agent answers out loud while the
  caption types. Speech recognition (Whisper large-v3-turbo, English and Turkish) and the voice (Supertonic) run
  locally with sherpa-onnx. No cloud speech service and no per-minute cost.
- **Prompts managed for you.** Atlas builds each system prompt from the agent's role, who you are, the team, the
  card, its memory and the project's `CLAUDE.md`/`AGENTS.md`. There are no prompt files to maintain. Long
  conversations are pruned and summarized near the context limit, but the full transcript is kept and agents can
  search it.
- **Built-in tools.** Files, ripgrep, shell (including background processes), web fetch and search, cards,
  schedules, memory and artifacts.
- **Usage.** Tokens per model and per day, plus a context gauge and your subscription quota next to the composer.
- **Light and crash-safe.** One Node process and one SQLite database (WAL), with no other state store. Every state
  change is a transaction. If you kill it at any moment and restart, every run resumes where it stopped, and an
  interruption doesn't count as a failure.
- **Desktop or server.** A Mac app (Electron), or the same engine on a VPS with a password login, opened in a browser.

## Models and subscriptions

Pick a model per agent, and override it per card or chat if you need to. Atlas never quietly switches to another model:
if a model is down, the run stops and shows the error.

- **Anthropic API keys.** Add several and they fail over in order, with cooldowns on 429s and billing errors.
- **Claude subscription.** Sign in with your Claude plan through OAuth.
- **ChatGPT plan.** OpenAI's *Sign in with ChatGPT*. Atlas registers under its own name.
- **Local models.** Atlas starts and supervises Ollama (and offers to install it with Homebrew), and pulls models
  from its library. Any OpenAI-compatible server (llama.cpp, LM Studio, vLLM) works too.

You can sign in more than one Claude or ChatGPT account. When one hits its usage limit, it's paused until its reset
time and the work moves to the next account. Keys and tokens are stored in the macOS Keychain on desktop, and on a
server in environment variables or an encrypted `secrets.enc` (below). They never go into the database, the logs or the UI.

## Build from source

Requirements: Node 24+, and macOS for the desktop app and voice.

```sh
git clone https://github.com/csoylu/atlas && cd atlas
cp .env.example .env     # optional: ANTHROPIC_API_KEY etc. Keys can also be added in the app.
npm install
npm run dev              # engine + UI with hot reload → http://localhost:5173
npm run desktop          # the same, in the Electron window
```

Install it as a real Mac app (builds it, then replaces `/Applications/Atlas.app`, quitting the running one):

```sh
npm -w @atlas/desktop run install:mac
```

On first launch, give your name and a few words about yourself (Settings → About you). Then add a model under
Settings → Subscriptions, API keys or Local.

**Server mode:** `npm run build && npm start` serves the built UI from the engine (http://localhost:4317). Set `ATLAS_PASSWORD` (12+
characters) to require a login, keep the engine on `127.0.0.1` and put Caddy (HTTPS) or Tailscale in front of it.
See `.env.example`. Agent commands always run in a bubblewrap sandbox there: install `bubblewrap` and `socat`, and on Ubuntu 24.04 add the AppArmor profile, as in
[docs/server-sandbox.md](docs/server-sandbox.md).

Secrets on a server (model keys typed in Settings, agent secrets) go in `<data dir>/secrets.enc`, encrypted with
AES-256-GCM under a key derived from a secrets password (scrypt). The password is never stored. Set
`ATLAS_SECRETS_PASSWORD` in the server's environment to unlock it at every start (the first start creates the file),
or leave it out and unlock from the UI after each restart (`POST /api/secrets/unlock`; Settings → Secrets once that
page ships). While locked, commands that use a secret and models whose key is in the file wait with « secret store
locked »; everything else works, keys from environment variables included. Back up `secrets.enc` with the database:
without the password it can't be read, and a lost password can't be recovered. After changing the password, update
`ATLAS_SECRETS_PASSWORD` too, or the next start stays locked.

**Contributing:** `npm run typecheck && npm test` before every commit. The restart test and the agent-loop test with a
fake provider must stay green. Read [CLAUDE.md](CLAUDE.md) for the rules and [docs/design.md](docs/design.md) for the
full design.

## License

Copyright (C) 2026 Can Soylu

This program is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General
Public License as published by the Free Software Foundation, version 3 ([LICENSE](LICENSE)). It is distributed WITHOUT
ANY WARRANTY. If you run a modified version for others over a network, you must offer them its source code (AGPL §13).
