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
const AUTO_MATCH_BOTS = process.env.AUTO_MATCH_BOTS === 'true';
const MATCH_INTERVAL_MS = Math.max(20, parseInt(process.env.MATCH_INTERVAL_SEC || '45', 10) || 45) * 1000;
const MATCH_CLOCK_LIMIT = Math.max(60, parseInt(process.env.MATCH_CLOCK_LIMIT || '180', 10) || 180);
const MATCH_CLOCK_INC = Math.max(0, parseInt(process.env.MATCH_CLOCK_INCREMENT || '2', 10) || 2);
const MATCH_RATED = process.env.MATCH_RATED !== 'false';
const MATCH_MIN_RATING = parseInt(process.env.MATCH_MIN_RATING || '1400', 10) || 1400;
const MATCH_MAX_RATING = parseInt(process.env.MATCH_MAX_RATING || '2600', 10) || 2600;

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
const recentMatchedBots = new Map(); // botId -> timestamp
let pendingOutgoingChallengeId = null;
let matchBackoffUntil = 0;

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

async function apiReq(method, endpoint, body = null, contentType = null, timeoutMs = 8000) {
  const headers = { Authorization: `Bearer ${TOKEN}` };
  if (contentType) headers['Content-Type'] = contentType;
  const opts = { method, headers, body };
  if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
    opts.signal = AbortSignal.timeout(timeoutMs);
  }
  const res = await fetch(`${BASE_URL}${endpoint}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, text, json };
}

async function postMoveWithRetry(gameId, uci) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const resp = await apiReq('POST', `/api/bot/game/${gameId}/move/${uci}`, null, null, 4500);
      if (resp.ok || resp.status === 400) return resp; // 400 = game already ended / illegal, no retry
      if (attempt < 3) await new Promise((r) => setTimeout(r, 250 * attempt));
    } catch (err) {
      console.error(`[game ${gameId}] move ${uci} attempt ${attempt} failed: ${err.message}`);
      if (attempt === 3) return { ok: false, status: 0, text: err.message };
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
  return { ok: false, status: 0, text: 'retries exhausted' };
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
  if (myTimeMs < 3000) return Math.max(60, Math.floor(myTimeMs * 0.07));
  if (myTimeMs < 10000) return Math.max(120, Math.floor(myTimeMs / 30 + inc * 0.35));
  const movesLeft = ply < 20 ? 36 : (ply < 60 ? 30 : 24);
  const target = Math.floor(myTimeMs / movesLeft + inc * 0.55);
  return Math.max(200, Math.min(1800, target));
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
      const t0 = Date.now();
      const res = await computeMove(normFen, moves, myTime, myInc);
      const best = res && res.bestmove;
      if (!best || best === '(none)') return;

      const mvResp = await postMoveWithRetry(gameId, best);
      const elapsed = Date.now() - t0;
      const ts = new Date().toTimeString().slice(0, 8);
      console.log(
        `[${ts}] [game ${gameId}] ply=${moves.length + 1} move=${best} (${elapsed}ms, clk=${Math.round((myTime || 0) / 1000)}s) eval=${formatScore(res.score)}` +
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

function speedFromClock(limitSec, incSec) {
  const est = limitSec + incSec * 40;
  if (est < 180) return 'bullet';
  if (est < 480) return 'blitz';
  if (est < 1500) return 'rapid';
  return 'classical';
}

async function fetchOnlineBots(limit = 60) {
  const res = await fetch(`${BASE_URL}/api/bot/online?nb=${limit}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/x-ndjson' },
  });
  if (!res.ok) return [];
  const text = await res.text();
  const bots = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { bots.push(JSON.parse(trimmed)); } catch {}
  }
  return bots;
}

async function tryMatchmakeBot() {
  if (!AUTO_MATCH_BOTS) return;
  if (Date.now() < matchBackoffUntil) return;
  if (activeGames.size > 0 || pendingOutgoingChallengeId) return;

  try {
    const bots = await fetchOnlineBots(60);
    const speed = speedFromClock(MATCH_CLOCK_LIMIT, MATCH_CLOCK_INC);
    const now = Date.now();
    const cooldownMs = 20 * 60 * 1000; // Don't re-challenge the same bot within 20 min

    const eligible = bots.filter((b) => {
      if (!b || !b.id) return false;
      const id = b.id.toLowerCase();
      if (id === botUserId) return false;
      if (b.disabled || b.tosViolation) return false;
      const lastTried = recentMatchedBots.get(id) || 0;
      if (now - lastTried < cooldownMs) return false;
      const perf = b.perfs && b.perfs[speed];
      const rating = perf && Number.isFinite(perf.rating) ? perf.rating : 1800;
      return rating >= MATCH_MIN_RATING && rating <= MATCH_MAX_RATING;
    });

    if (eligible.length === 0) {
      // Clear expired cooldowns and relax slightly next cycle
      console.log(`[matchmaker] No eligible ${speed} bots (${MATCH_MIN_RATING}-${MATCH_MAX_RATING}) online right now`);
      return;
    }

    const target = eligible[Math.floor(Math.random() * eligible.length)];
    const targetId = target.id.toLowerCase();
    recentMatchedBots.set(targetId, now);

    const body = new URLSearchParams({
      rated: MATCH_RATED ? 'true' : 'false',
      'clock.limit': String(MATCH_CLOCK_LIMIT),
      'clock.increment': String(MATCH_CLOCK_INC),
      variant: 'standard',
    }).toString();

    const resp = await apiReq('POST', `/api/challenge/${target.username}`, body, 'application/x-www-form-urlencoded');
    if (resp.status === 429) {
      console.log('[matchmaker] Rate limited (429) — backing off 5 minutes');
      matchBackoffUntil = Date.now() + 5 * 60 * 1000;
      return;
    }
    if (!resp.ok) {
      const errMsg = (resp.json && resp.json.error) || resp.text || `HTTP ${resp.status}`;
      console.log(`[matchmaker] Challenge to ${target.username} rejected: ${errMsg}`);
      if (/limit|max|quota|day/i.test(errMsg)) {
        console.log('[matchmaker] Daily bot-vs-bot limit reached — backing off 30 minutes');
        matchBackoffUntil = Date.now() + 30 * 60 * 1000;
      }
      return;
    }

    const chId = resp.json && resp.json.challenge && resp.json.challenge.id;
    const perf = target.perfs && target.perfs[speed];
    const rStr = perf && perf.rating ? perf.rating : '?';
    console.log(`[matchmaker] Challenged BOT ${target.username} (${speed} ${rStr}) — ${MATCH_CLOCK_LIMIT / 60}+${MATCH_CLOCK_INC} ${MATCH_RATED ? 'rated' : 'casual'} (id=${chId || '?'})`);

    if (chId) {
      pendingOutgoingChallengeId = chId;
      setTimeout(async () => {
        if (pendingOutgoingChallengeId === chId) {
          pendingOutgoingChallengeId = null;
          await apiReq('POST', `/api/challenge/${chId}/cancel`);
          console.log(`[matchmaker] Cancelled unanswered challenge ${chId} to ${target.username}`);
        }
      }, 22000).unref();
    }
  } catch (err) {
    console.error('[matchmaker] error:', err.message);
  }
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

  if (AUTO_MATCH_BOTS) {
    console.log(`[matchmaker] Enabled: challenging online bots (${MATCH_MIN_RATING}-${MATCH_MAX_RATING} Elo, ${MATCH_CLOCK_LIMIT / 60}+${MATCH_CLOCK_INC} ${MATCH_RATED ? 'rated' : 'casual'}) every ${Math.round(MATCH_INTERVAL_MS / 1000)}s when idle`);
    setTimeout(() => tryMatchmakeBot(), 4000).unref();
    setInterval(() => tryMatchmakeBot(), MATCH_INTERVAL_MS).unref();
  }

  while (true) {
    try {
      await streamNdjson('/api/stream/event', async (ev) => {
        if (ev.type === 'challenge') {
          await handleChallenge(ev.challenge);
        } else if (ev.type === 'challengeDeclined' || ev.type === 'challengeCanceled') {
          if (ev.challenge && ev.challenge.id && ev.challenge.id === pendingOutgoingChallengeId) {
            pendingOutgoingChallengeId = null;
            console.log(`[matchmaker] Outgoing challenge ${ev.challenge.id} ${ev.type} (${ev.challenge.declineReason || 'declined'})`);
          }
        } else if (ev.type === 'gameStart' && ev.game && ev.game.id) {
          if (pendingOutgoingChallengeId === ev.game.id) pendingOutgoingChallengeId = null;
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
