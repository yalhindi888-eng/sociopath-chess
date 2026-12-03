#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency Lichess BOT runner for Sociopath Chess.
 * Connects to Lichess's official Bot Streaming API, accepts challenges,
 * plays Stockfish-verified disrespect moves, and posts live Sociopath reactions in game chat.
 */

const fs = require('fs');
const path = require('path');
const { UciEngine } = require('../src/uci-client');
const { PolyglotBook, START_FEN, parseBoardState, formatScore } = require('../src/board');
const { applyAntiTheory, applySociopathModes } = require('../src/sociopath');

// Load local .env if present (without external dotenv dependency)
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (k && !(k in process.env)) process.env[k] = v;
    }
  }
}

const TOKEN = process.env.LICHESS_TOKEN || '';
if (!TOKEN) {
  console.error('ERROR: Missing LICHESS_TOKEN in environment or .env');
  process.exit(1);
}

const BASE_URL = (process.env.LICHESS_URL || 'https://lichess.org').replace(/\/+$/, '');
const PRIMARY_PATH = process.env.PRIMARY_ENGINE || process.env.JACKAL_PATH || process.env.STOCKFISH_PATH || 'stockfish';
const VERIFIER_PATH = process.env.VERIFIER_ENGINE || process.env.STOCKFISH_PATH || PRIMARY_PATH;
const BOOK_PATH = process.env.BOOK_PATH || '';
const THREADS = Math.max(1, parseInt(process.env.THREADS || '4', 10) || 4);
const HASH = Math.max(16, parseInt(process.env.HASH || '256', 10) || 256);
const MAX_GAMES = Math.max(1, parseInt(process.env.MAX_CONCURRENT_GAMES || '2', 10) || 2);
const ANTI_HUMAN = process.env.ANTI_HUMAN !== 'false';
const ANTI_THEORY = process.env.ANTI_THEORY !== 'false';
const SOCIOPATH = process.env.SOCIOPATH !== 'false';
const BONGCLOUD = process.env.BONGCLOUD === 'true';
const VERIFY_MOVETIME = Math.max(25, parseInt(process.env.VERIFY_MOVETIME || '90', 10) || 90);
const MIN_WIN_CP = Math.max(250, parseInt(process.env.MIN_WIN_CP || '550', 10) || 550);

const CHAT_QUIPS = {
  anti_theory: [
    'Opening theory? Never heard of it.',
    'Closing your Chessable course on move 1.',
    'Leaving the book early. Good luck!',
  ],
  bongcloud: [
    '2. Ke2. Developing the King with tempo.',
    'The Bongcloud is objectively winning psychologically.',
  ],
  flex_mate: [
    'I had a normal Queen checkmate, but that felt too polite.',
    'Flex checkmate delivered. GG!',
  ],
  underpromo: [
    'Promote to a Queen? Too easy. Have a Knight instead.',
    'Stockfish confirmed I still win with a Knight. Enjoy!',
    'Refusing to make a Queen out of pure principle.',
  ],
  sacrifice: [
    'Go ahead, take the free piece. Stockfish already signed off on this.',
    'Piece donated. Eval bar still completely cooked.',
    'Material is just a social construct anyway.',
  ],
  zugzwang: [
    'Zugzwang Cage: you have literally 1 legal move.',
    'Every square taken except one. Your move.',
  ],
  cold_shoulder: [
    'Nice threat! Anyway, pushing a wing pawn.',
    'Saw your attack. Decided to ignore it.',
  ],
  king_march: [
    'My King is walking straight over to say hello.',
    'King march initiated. No escort needed.',
  ],
};

function pickQuip(mode) {
  const arr = CHAT_QUIPS[mode];
  if (!arr || arr.length === 0) return null;
  return arr[Math.floor(Math.random() * arr.length)];
}

let botUserId = '';
let primaryEngine = null;
let verifierEngine = null;
let openingBook = null;
let engineLock = Promise.resolve();
const activeGames = new Set();

function withEngineLock(fn) {
  const next = engineLock.then(fn, fn);
  engineLock = next.catch(() => {});
  return next;
}

async function initEngines() {
  primaryEngine = new UciEngine(PRIMARY_PATH, 'primary');
  await primaryEngine.start();
  primaryEngine.setOption('Threads', THREADS);
  primaryEngine.setOption('Hash', HASH);
  if (ANTI_HUMAN) {
    primaryEngine.setOption('UCI_Opponent', 'none 1500 human Human');
    primaryEngine.setOption('Contempt', 750);
    primaryEngine.setOption('UCI_RatingAdv', 1400);
  }
  await primaryEngine.isReady();

  if (PRIMARY_PATH === VERIFIER_PATH) {
    verifierEngine = primaryEngine;
  } else {
    verifierEngine = new UciEngine(VERIFIER_PATH, 'verifier');
    await verifierEngine.start();
    verifierEngine.setOption('Threads', THREADS);
    verifierEngine.setOption('Hash', Math.min(256, HASH));
    await verifierEngine.isReady();
  }

  if (BOOK_PATH && fs.existsSync(BOOK_PATH)) {
    openingBook = new PolyglotBook(BOOK_PATH);
  }
  console.log(`[engine] Primary=${primaryEngine.idName} | Verifier=${verifierEngine.idName}`);
}

async function apiReq(method, endpoint, body = null, contentType = null) {
  const headers = { Authorization: `Bearer ${TOKEN}` };
  if (contentType) headers['Content-Type'] = contentType;
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method,
    headers,
    body,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, text, json };
}

async function sendChat(gameId, text, room = 'player') {
  if (!text) return;
  try {
    const body = new URLSearchParams({ room, text }).toString();
    await apiReq('POST', `/api/bot/game/${gameId}/chat`, body, 'application/x-www-form-urlencoded');
  } catch {}
}

async function streamNdjson(endpoint, onEvent) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/x-ndjson',
    },
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} on ${endpoint}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        await onEvent(JSON.parse(line));
      } catch (err) {
        console.error(`[stream ${endpoint}] handler error:`, err.message);
      }
    }
  }
}

function chooseMoveTimeMs(myTimeMs, myIncMs, ply) {
  if (!Number.isFinite(myTimeMs) || myTimeMs <= 0) return 500;
  const inc = Number.isFinite(myIncMs) ? myIncMs : 0;
  if (myTimeMs < 3000) return Math.max(80, Math.floor(myTimeMs * 0.08));
  if (myTimeMs < 10000) return Math.max(150, Math.floor(myTimeMs / 28 + inc * 0.4));
  const movesLeft = ply < 20 ? 32 : (ply < 60 ? 26 : 20);
  const target = Math.floor(myTimeMs / movesLeft + inc * 0.65);
  return Math.max(250, Math.min(2800, target));
}

async function computeMove(fen, moves, myTimeMs, myIncMs) {
  return withEngineLock(async () => {
    const normFen = !fen || fen === 'startpos' ? START_FEN : fen;
    const state = parseBoardState(normFen, moves);
    const ply = state ? state.ply : moves.length;
    const lowClock = Number.isFinite(myTimeMs) && myTimeMs < 4000;
    const moveTimeMs = chooseMoveTimeMs(myTimeMs, myIncMs, ply);

    const wantAntiTheory = ANTI_THEORY && ply <= 12 && !lowClock;
    const searchMultiPv = wantAntiTheory ? 8 : 1;

    let result = await primaryEngine.search({
      fen: normFen,
      moves,
      goCmd: `go movetime ${moveTimeMs}`,
      multipv: searchMultiPv,
    });

    if (wantAntiTheory) {
      result = applyAntiTheory(result, normFen, moves, {
        book: openingBook,
        maxReturnLines: 3,
      });
    }

    if (SOCIOPATH && !lowClock) {
      result = await applySociopathModes(result, normFen, moves, verifierEngine, {
        maxReturnLines: 3,
        bongcloud: BONGCLOUD,
        minWinCp: MIN_WIN_CP,
        verifyMoveTime: VERIFY_MOVETIME,
        onLog: (msg) => console.log(msg),
      });
    }
    return result;
  });
}

async function playGame(gameId) {
  if (activeGames.has(gameId)) return;
  activeGames.add(gameId);
  console.log(`[game ${gameId}] Started`);

  let initialFen = START_FEN;
  let myColor = 'w';
  let thinking = false;
  let lastChatAt = 0;
  let greeted = false;
  let lastPlayedPly = -1;

  const maybeMove = async (st) => {
    if (!st || st.status !== 'started') return;
    const moves = st.moves ? st.moves.trim().split(/\s+/).filter(Boolean) : [];
    const normFen = !initialFen || initialFen === 'startpos' ? START_FEN : initialFen;
    const state = parseBoardState(normFen, moves);
    if (!state) return;
    if (state.turn !== myColor) return;
    if (thinking || lastPlayedPly === moves.length) return;

    thinking = true;
    lastPlayedPly = moves.length;
    try {
      const myTime = myColor === 'w' ? st.wtime : st.btime;
      const myInc = myColor === 'w' ? st.winc : st.binc;
      const res = await computeMove(normFen, moves, myTime, myInc);
      const best = res && res.bestmove;
      if (!best || best === '(none)') return;

      const mvResp = await apiReq('POST', `/api/bot/game/${gameId}/move/${best}`);
      console.log(
        `[game ${gameId}] ply=${moves.length + 1} move=${best} eval=${formatScore(res.score)}` +
        `${res.sociopathMode ? ` [${res.sociopathMode}]` : ''} ok=${mvResp.ok}`
      );

      if (mvResp.ok && res.sociopathMode) {
        const now = Date.now();
        // Throttle chat quips to at most once every 12 seconds (always announce flex_mate/underpromo!)
        const urgent = res.sociopathMode === 'flex_mate' || res.sociopathMode === 'underpromo' || res.sociopathMode === 'bongcloud';
        if (urgent || now - lastChatAt > 12000) {
          const quip = pickQuip(res.sociopathMode);
          if (quip) {
            lastChatAt = now;
            await sendChat(gameId, quip);
          }
        }
      }
    } catch (err) {
      console.error(`[game ${gameId}] move error:`, err.message);
      lastPlayedPly = -1;
    } finally {
      thinking = false;
    }
  };

  try {
    await streamNdjson(`/api/bot/game/stream/${gameId}`, async (ev) => {
      if (ev.type === 'gameFull') {
        initialFen = ev.initialFen && ev.initialFen !== 'startpos' ? ev.initialFen : START_FEN;
        const whiteId = ev.white && ev.white.id ? ev.white.id.toLowerCase() : '';
        myColor = whiteId === botUserId ? 'w' : 'b';
        console.log(`[game ${gameId}] Playing as ${myColor === 'w' ? 'White' : 'Black'} vs ${(myColor === 'w' ? ev.black?.name : ev.white?.name) || 'opponent'}`);
        if (!greeted) {
          greeted = true;
          await sendChat(gameId, 'Sociopath Chess online (Stockfish-verified disrespect). Good luck!');
        }
        await maybeMove(ev.state);
      } else if (ev.type === 'gameState') {
        if (ev.status && ev.status !== 'started') {
          console.log(`[game ${gameId}] Finished: ${ev.status} (winner=${ev.winner || 'draw'})`);
          await sendChat(gameId, 'GG! Source: github.com/yalhindi888-eng/sociopath-chess');
          return;
        }
        await maybeMove(ev);
      }
    });
  } catch (err) {
    console.error(`[game ${gameId}] stream error:`, err.message);
  } finally {
    activeGames.delete(gameId);
  }
}

async function handleChallenge(ch) {
  if (!ch || !ch.id) return;
  const challengerId = ch.challenger && ch.challenger.id ? ch.challenger.id.toLowerCase() : '';
  if (challengerId === botUserId) return; // Outgoing challenge

  const variantKey = ch.variant && ch.variant.key ? ch.variant.key : 'standard';
  if (variantKey !== 'standard' && variantKey !== 'fromPosition') {
    console.log(`[challenge ${ch.id}] Declining unsupported variant: ${variantKey}`);
    await apiReq('POST', `/api/challenge/${ch.id}/decline`, 'reason=variant', 'application/x-www-form-urlencoded');
    return;
  }
  if (ch.speed === 'correspondence') {
    console.log(`[challenge ${ch.id}] Declining correspondence`);
    await apiReq('POST', `/api/challenge/${ch.id}/decline`, 'reason=timeControl', 'application/x-www-form-urlencoded');
    return;
  }
  if (activeGames.size >= MAX_GAMES) {
    console.log(`[challenge ${ch.id}] Busy (${activeGames.size}/${MAX_GAMES} games), declining`);
    await apiReq('POST', `/api/challenge/${ch.id}/decline`, 'reason=later', 'application/x-www-form-urlencoded');
    return;
  }

  const acc = await apiReq('POST', `/api/challenge/${ch.id}/accept`);
  console.log(`[challenge ${ch.id}] Accepted ${ch.speed} (${variantKey}) from ${ch.challenger?.name || 'unknown'} ok=${acc.ok}`);
}

async function main() {
  const acct = await apiReq('GET', '/api/account');
  if (!acct.ok || !acct.json || !acct.json.id) {
    console.error('ERROR: Failed to authenticate with Lichess:', acct.status, acct.text);
    process.exit(1);
  }
  botUserId = acct.json.id.toLowerCase();
  if (acct.json.title !== 'BOT') {
    console.error(`ERROR: Account "${acct.json.username}" is not a BOT account (title=${acct.json.title || 'none'}).`);
    process.exit(1);
  }

  await initEngines();
  console.log(`[lichess] Online as BOT ${acct.json.username} (${acct.json.url}) — waiting for challenges...`);

  while (true) {
    try {
      await streamNdjson('/api/stream/event', async (ev) => {
        if (ev.type === 'challenge') {
          await handleChallenge(ev.challenge);
        } else if (ev.type === 'gameStart' && ev.game && ev.game.id) {
          playGame(ev.game.id);
        }
      });
    } catch (err) {
      console.error('[lichess] Event stream disconnected:', err.message, '— reconnecting in 5s...');
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

process.on('SIGINT', () => {
  if (primaryEngine) primaryEngine.quit();
  if (verifierEngine && verifierEngine !== primaryEngine) verifierEngine.quit();
  if (openingBook) openingBook.close();
  process.exit(0);
});

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
