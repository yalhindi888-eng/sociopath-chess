# 🐺 Sociopath Chess — Stockfish-Verified Disrespect UCI Meta-Engine

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](https://nodejs.org/)
[![Protocol: UCI](https://img.shields.io/badge/protocol-UCI-orange.svg)](#uci-options)
[![Challenge on Lichess](https://img.shields.io/badge/Lichess%20BOT-Challenge%20Now-purple.svg)](https://lichess.org/@/SociopathChess)

> **What if a 3400+ Elo aggressive MCTS chess engine knew it was playing a human—and asked Stockfish to verify every single act of psychological warfare?**

⚔️ **[Challenge the Live Lichess BOT (`@SociopathChess`)](https://lichess.org/@/SociopathChess)** — accepts Bullet, Blitz, Rapid & Classical challenges and talks trash in chat whenever it underpromotes to a Knight or sacrifices a piece!

**Sociopath Chess** is a zero-dependency UCI meta-engine that wraps **[Jackal 2.0 MCTS](https://github.com/TomaszJaworski777/Jackal)** (or *any* UCI engine—Stockfish, Patricia, Leela) and pairs it with a **[Stockfish](https://github.com/official-stockfish/Stockfish)** verifier.

It drags humans out of memorized opening theory on move 1, plays suffocating high-contempt complications, and—the moment it reaches a 100% winning position—unlocks **7 Stockfish-verified disrespect modes** without *ever* blundering a won game, stalemating, or stalling a forced mate.

---

## 😈 What It Actually Does

| Priority | Mode | What happens on the board | Safety Guard |
| :---: | :--- | :--- | :--- |
| **0** | **Anti-Theory Opening Dodge** | Dodges common human mainlines (`1. e4`, `1. d4`, `1. c4`, `1. Nf3` + optional Polyglot book moves) on moves 1–6 | Stays within `48 cp` of `#1` (never below `-0.50`) |
| **1** | **Opening Bongcloud** *(opt-in)* | Plays `2. Ke2` / `2... Ke7` when `Bongcloud=true` | Disabled by default |
| **2** | **Flex-Checkmate Priority** | Scans **every** legal mate-in-1 and chooses the most disrespectful one: `En Passant# > Castling# > =N/#B# > Pawn# > Knight# > Discovered King# > Bishop# > Rook# > Queen#` | Instant M1, zero delay |
| **3** | **Never-Queen Policy (`=N` / `=B`)** | Refuses to promote pawns to a Queen—underpromotes to a **Knight** (or Bishop) instead | Verified `>= +5.5` or forced mate by Stockfish |
| **4** | **Highest-Value Piece Sacrifice** | Sacrifices the highest-value piece possible (**Queen > Rook > Minor**) | Verified `>= +5.5` or forced mate by Stockfish |
| **5** | **Zugzwang Cage** | Picks a quiet move leaving the opponent with **exactly 1 legal reply** | Never stalemates; disabled at `<= M5` |
| **6** | **Cold Shoulder (Ignore Threat)** | Leaves an attacked piece hanging and calmly pushes a safe wing pawn (`a/b/g/h`) | Verified `>= +7.5` by Stockfish |
| **7** | **Disrespectful King March** | Marches its King straight toward the enemy King while crushing | Anti-mate-stall + 50-move-rule guard |

---

## 💀 Proof Against Maia-3 (2600 Elo)

In a full live match (`Jackal 2.0 Anti-Human + Sociopath` vs `Maia-3 2600 Elo`):
- **Moves 1–5:** `1. e3`, `2. Be2`, `4. O-O`, `5. c3` — Anti-Theory dodged Maia's opening book completely and reached **+14.5** by move 25.
- **Move 45:** **`45. b8=N+`** — Stockfish-verified Knight Underpromotion with check.
- **Move 51:** **`51. Nb4`** — Offered a Knight sacrifice; Maia took it, eval stayed **+8.9**.
- **Move 65:** **`65. h6`** — *Cold Shoulder*: Maia's King attacked Jackal's Rook on `g5`, Jackal ignored it completely and pushed the `h`-pawn; Maia took the Rook, Jackal still delivered clean checkmate.
- **0 stalemates. 0 losing blunders. 0 threefold repetitions.**

---

## ⚡ Quickstart (60 Seconds)

Works in **En Croissant**, **CuteChess**, **Nibbler**, **Arena**, and **[`lichess-bot`](https://github.com/lichess-bot-devs/lichess-bot)**.

### 1. Clone (Zero npm dependencies!)
```bash
git clone https://github.com/yalhindi888-eng/sociopath-chess.git
cd sociopath-chess
```

### 2. Run with Stockfish-only (easiest) or Jackal 2.0 + Stockfish (maximum chaos)
```bash
# Option A: Jackal 2.0 MCTS primary + Stockfish verifier (recommended!)
PRIMARY_ENGINE=/path/to/jackal VERIFIER_ENGINE=/path/to/stockfish node bin/sociopath-uci.js

# Option B: Stockfish-only (works out of the box with just Stockfish!)
STOCKFISH_PATH=/path/to/stockfish node bin/sociopath-uci.js
```

### 3. Test the Knight Underpromotion Live
```bash
STOCKFISH_PATH=/path/to/stockfish npm test
```
Or paste these test FENs into any UCI GUI loaded with `sociopath-uci.js`:
- **Knight Underpromotion (`e8=N`):** `6k1/4Ppp1/7p/8/8/8/5PPP/R3R1K1 w - - 0 1`
- **Double Knight Swarm:** `7k/3PP1p1/7p/8/8/8/5PPP/R5K1 w - - 0 1`

---

## 🤖 Run as a 24/7 Lichess Bot (Zero Dependencies!)

Sociopath Chess ships with a **built-in zero-dependency Lichess Bot runner** ([bin/lichess-bot.js](bin/lichess-bot.js))—complete with live Sociopath trash-talk in Lichess game chat and low-clock bullet protection:

```bash
cp .env.example .env
# Add your LICHESS_TOKEN and PRIMARY_ENGINE / VERIFIER_ENGINE paths in .env
npm run lichess
```

Prefer the official Python [`lichess-bot`](https://github.com/lichess-bot-devs/lichess-bot) client? Drop [examples/lichess-bot-config.yml](examples/lichess-bot-config.yml) in and point it at `bin/sociopath-uci.js`.

---

## ⚙️ UCI Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `PrimaryEngine` | string | `stockfish` | Path to primary UCI engine (recommended: Jackal 2.0 binary) |
| `VerifierEngine` | string | `stockfish` | Path to Stockfish binary for 100%-win verification |
| `BookPath` | string | *(empty)* | Optional Polyglot `.bin` book to **actively dodge** in Anti-Theory mode |
| `Threads` | spin | `4` | CPU threads passed to underlying engines |
| `Hash` | spin | `256` | Hash table size in MB |
| `AntiHuman` | check | `true` | Sets `UCI_Opponent`, `Contempt=750`, `UCI_RatingAdv=1400` on engines that support them (like Jackal) |
| `AntiTheory` | check | `true` | Dodges common human openings & book moves on moves 1–6 |
| `Sociopath` | check | `true` | Enables all Stockfish-verified disrespect modes |
| `Bongcloud` | check | `false` | Forces `2. Ke2` / `2... Ke7` on move 2 |
| `VerifyMoveTime` | spin | `100` | Stockfish verification time per candidate move (ms) |
| `MinWinCp` | spin | `550` | Minimum verified advantage in centipawns (`550` = `+5.5`) required to allow a troll move |

---

## ⚖️ Fair Play & Credits

- **Fair Play:** Built strictly for **offline fun, engine tournaments, and official Lichess `BOT` accounts**. Never use chess engines or assistance tools in rated human games.
- **License:** Licensed under **GNU GPL v3.0** ([LICENSE](LICENSE)).
- **Credits & Upstream Projects:**
  - **[Jackal](https://github.com/TomaszJaworski777/Jackal)** by Tomasz Jaworski (GPL-3.0) — aggressive MCTS chess engine that pairs absurdly well with this wrapper.
  - **[Stockfish](https://github.com/official-stockfish/Stockfish)** (GPL-3.0) — powers the 100%-win verification layer.
  - No third-party engine binaries are bundled in this repository; download or build Jackal and Stockfish directly from their official repositories.
