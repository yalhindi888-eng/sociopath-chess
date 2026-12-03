#!/usr/bin/env node
'use strict';

const readline = require('readline');
const { UciEngine } = require('../src/uci-client');
const { PolyglotBook, START_FEN, parseBoardState } = require('../src/board');
const { applyAntiTheory, applySociopathModes } = require('../src/sociopath');

const config = {
  primaryPath: process.env.PRIMARY_ENGINE || process.env.JACKAL_PATH || process.env.STOCKFISH_PATH || 'stockfish',
  verifierPath: process.env.VERIFIER_ENGINE || process.env.STOCKFISH_PATH || process.env.PRIMARY_ENGINE || 'stockfish',
  bookPath: process.env.BOOK_PATH || '',
  threads: parseInt(process.env.THREADS || '4', 10) || 4,
  hash: parseInt(process.env.HASH || '256', 10) || 256,
  multipv: 1,
  antiHuman: process.env.ANTI_HUMAN !== 'false',
  antiTheory: process.env.ANTI_THEORY !== 'false',
  sociopath: process.env.SOCIOPATH !== 'false',
  bongcloud: process.env.BONGCLOUD === 'true',
  verifyMoveTime: parseInt(process.env.VERIFY_MOVETIME || '100', 10) || 100,
  minWinCp: parseInt(process.env.MIN_WIN_CP || '550', 10) || 550,
};

let primaryEngine = null;
let verifierEngine = null;
let sameBinary = false;
let openingBook = null;

let currentFen = START_FEN;
let currentMoves = [];
let searching = false;

function out(line) {
  process.stdout.write(`${line}\n`);
}

async function ensureEngines() {
  if (!primaryEngine) {
    primaryEngine = new UciEngine(config.primaryPath, 'primary');
    await primaryEngine.start();
    configurePrimary();
  }
  sameBinary = config.primaryPath === config.verifierPath;
  if (sameBinary) {
    verifierEngine = primaryEngine;
  } else if (!verifierEngine) {
    verifierEngine = new UciEngine(config.verifierPath, 'verifier');
    await verifierEngine.start();
    verifierEngine.setOption('Threads', Math.max(1, config.threads));
    verifierEngine.setOption('Hash', Math.min(256, config.hash));
    await verifierEngine.isReady();
  }
  if (config.bookPath && (!openingBook || openingBook.filePath !== config.bookPath)) {
    if (openingBook) openingBook.close();
    openingBook = new PolyglotBook(config.bookPath);
  }
}

function configurePrimary() {
  if (!primaryEngine || !primaryEngine.ready) return;
  primaryEngine.setOption('Threads', Math.max(1, config.threads));
  primaryEngine.setOption('Hash', Math.max(16, config.hash));
  if (config.antiHuman) {
    // Jackal 2.0 MCTS & Contempt-supporting engines ramp up human-crushing complications
    primaryEngine.setOption('UCI_Opponent', 'none 1500 human Human');
    primaryEngine.setOption('Contempt', 750);
    primaryEngine.setOption('UCI_RatingAdv', 1400);
  }
}

function parseGoCommand(cmd) {
  const parts = cmd.trim().split(/\s+/);
  const parsed = {};
  for (let i = 1; i < parts.length; i++) {
    const k = parts[i];
    if (['movetime', 'depth', 'nodes', 'wtime', 'btime', 'winc', 'binc', 'movestogo'].includes(k) && parts[i + 1]) {
      parsed[k] = parseInt(parts[++i], 10);
    } else if (k === 'infinite') {
      parsed.infinite = true;
    }
  }
  return parsed;
}

function buildEffectiveGoCmd(rawGo, turn) {
  const p = parseGoCommand(rawGo);
  // Check remaining clock so we never flag in bullet while Stockfish verifies a troll move!
  const myTime = turn === 'w' ? p.wtime : p.btime;
  const lowClock = Number.isFinite(myTime) && myTime < 2500;
  return { goCmd: rawGo, lowClock };
}

async function handleGo(rawGo) {
  searching = true;
  try {
    await ensureEngines();
    const state = parseBoardState(currentFen, currentMoves);
    const turn = state ? state.turn : 'w';
    const ply = state ? state.ply : currentMoves.length;
    const { goCmd, lowClock } = buildEffectiveGoCmd(rawGo, turn);

    const wantAntiTheory = config.antiTheory && ply <= 12;
    const searchMultiPv = wantAntiTheory ? Math.max(config.multipv, 8) : Math.max(config.multipv, 1);

    let result = await primaryEngine.search({
      fen: currentFen,
      moves: currentMoves,
      goCmd,
      multipv: searchMultiPv,
      onInfo: (line) => {
        // Stream live MultiPV 1 info lines to GUI
        if (!line.includes(' multipv ') || line.includes(' multipv 1 ')) {
          out(line);
        }
      },
    });

    if (wantAntiTheory && !lowClock) {
      result = applyAntiTheory(result, currentFen, currentMoves, {
        book: openingBook,
        maxReturnLines: config.multipv,
      });
      if (result.sociopathMode === 'anti_theory') {
        out(`info string [sociopath] ${result.sociopathLabel} -> ${result.bestmove}`);
      }
    }

    if (config.sociopath && !lowClock) {
      result = await applySociopathModes(result, currentFen, currentMoves, verifierEngine, {
        maxReturnLines: config.multipv,
        bongcloud: config.bongcloud,
        minWinCp: config.minWinCp,
        verifyMoveTime: config.verifyMoveTime,
        onLog: (msg) => out(`info string ${msg}`),
      });
    }

    if (result.score && result.bestmove && result.bestmove !== '(none)') {
      const scoreStr = result.score.type === 'mate'
        ? `mate ${result.score.value}`
        : `cp ${result.score.value}`;
      out(`info depth ${result.depth || 1} score ${scoreStr} pv ${result.pv || result.bestmove}`);
    }

    const best = result.bestmove || '(none)';
    const ponderPart = result.ponder ? ` ponder ${result.ponder}` : '';
    out(`bestmove ${best}${ponderPart}`);
  } catch (err) {
    out(`info string [sociopath] error: ${err.message}`);
    out('bestmove (none)');
  } finally {
    searching = false;
  }
}

function handlePosition(line) {
  const rest = line.slice('position'.length).trim();
  const movesIdx = rest.indexOf(' moves ');
  const posPart = movesIdx >= 0 ? rest.slice(0, movesIdx).trim() : rest;
  const movesPart = movesIdx >= 0 ? rest.slice(movesIdx + 7).trim() : '';

  if (posPart.startsWith('startpos')) {
    currentFen = START_FEN;
  } else if (posPart.startsWith('fen ')) {
    currentFen = posPart.slice(4).trim();
  }
  currentMoves = movesPart ? movesPart.split(/\s+/).filter(Boolean) : [];
}

function handleSetOption(line) {
  const m = /^setoption\s+name\s+(.+?)(?:\s+value\s+(.*))?$/i.exec(line);
  if (!m) return;
  const name = m[1].trim().toLowerCase();
  const val = (m[2] || '').trim();

  if (name === 'primaryengine') {
    if (val && val !== config.primaryPath) {
      config.primaryPath = val;
      if (primaryEngine) { primaryEngine.quit(); primaryEngine = null; }
    }
  } else if (name === 'verifierengine') {
    if (val && val !== config.verifierPath) {
      config.verifierPath = val;
      if (verifierEngine && verifierEngine !== primaryEngine) verifierEngine.quit();
      verifierEngine = null;
    }
  } else if (name === 'bookpath') {
    config.bookPath = val;
  } else if (name === 'threads') {
    config.threads = Math.max(1, parseInt(val, 10) || 1);
    configurePrimary();
    if (verifierEngine && verifierEngine !== primaryEngine) verifierEngine.setOption('Threads', config.threads);
  } else if (name === 'hash') {
    config.hash = Math.max(16, parseInt(val, 10) || 128);
    configurePrimary();
    if (verifierEngine && verifierEngine !== primaryEngine) verifierEngine.setOption('Hash', Math.min(256, config.hash));
  } else if (name === 'multipv') {
    config.multipv = Math.max(1, parseInt(val, 10) || 1);
  } else if (name === 'antihuman') {
    config.antiHuman = val.toLowerCase() === 'true';
    configurePrimary();
  } else if (name === 'antitheory') {
    config.antiTheory = val.toLowerCase() === 'true';
  } else if (name === 'sociopath') {
    config.sociopath = val.toLowerCase() === 'true';
  } else if (name === 'bongcloud') {
    config.bongcloud = val.toLowerCase() === 'true';
  } else if (name === 'verifymovetime') {
    config.verifyMoveTime = Math.max(20, parseInt(val, 10) || 100);
  } else if (name === 'minwincp') {
    config.minWinCp = Math.max(200, parseInt(val, 10) || 550);
  } else if (primaryEngine) {
    primaryEngine.setOption(m[1].trim(), val);
  }
}

let queue = Promise.resolve();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;

  if (line === 'stop') {
    if (primaryEngine) primaryEngine.stop();
    if (verifierEngine && verifierEngine !== primaryEngine) verifierEngine.stop();
    return;
  }

  queue = queue.then(async () => {
    if (line === 'quit') {
      if (primaryEngine) primaryEngine.quit();
      if (verifierEngine && verifierEngine !== primaryEngine) verifierEngine.quit();
      if (openingBook) openingBook.close();
      process.exit(0);
    } else if (line === 'uci') {
      out('id name Sociopath Chess 1.0');
      out('id author yalhindi888-eng');
      out(`option name PrimaryEngine type string default ${config.primaryPath}`);
      out(`option name VerifierEngine type string default ${config.verifierPath}`);
      out(`option name BookPath type string default ${config.bookPath}`);
      out(`option name Threads type spin default ${config.threads} min 1 max 128`);
      out(`option name Hash type spin default ${config.hash} min 16 max 8192`);
      out(`option name MultiPV type spin default ${config.multipv} min 1 max 10`);
      out(`option name AntiHuman type check default ${config.antiHuman}`);
      out(`option name AntiTheory type check default ${config.antiTheory}`);
      out(`option name Sociopath type check default ${config.sociopath}`);
      out(`option name Bongcloud type check default ${config.bongcloud}`);
      out(`option name VerifyMoveTime type spin default ${config.verifyMoveTime} min 20 max 2000`);
      out(`option name MinWinCp type spin default ${config.minWinCp} min 200 max 2000`);
      out('uciok');
    } else if (line === 'isready') {
      await ensureEngines();
      if (primaryEngine) await primaryEngine.isReady();
      if (verifierEngine && verifierEngine !== primaryEngine) await verifierEngine.isReady();
      out('readyok');
    } else if (line === 'ucinewgame') {
      currentFen = START_FEN;
      currentMoves = [];
      if (primaryEngine) await primaryEngine.newGame();
      if (verifierEngine && verifierEngine !== primaryEngine) await verifierEngine.newGame();
    } else if (line.startsWith('setoption ')) {
      handleSetOption(line);
    } else if (line.startsWith('position ')) {
      handlePosition(line);
    } else if (line.startsWith('go')) {
      await handleGo(line);
    }
  }).catch((err) => {
    out(`info string [sociopath] internal error: ${err.message}`);
  });
});
