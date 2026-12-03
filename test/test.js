'use strict';

const assert = require('assert');
const path = require('path');
const { spawn } = require('child_process');
const { parseBoardState, generateAllLegalMoves, isLegalMoveOnState } = require('../src/board');

const UCI_BIN = path.join(__dirname, '..', 'bin', 'sociopath-uci.js');
const ENGINE_BIN = process.env.STOCKFISH_PATH || process.env.PRIMARY_ENGINE || '';

function runUnitTests() {
  // 1) Starting position must have exactly 20 legal moves
  const start = parseBoardState('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1');
  assert.strictEqual(generateAllLegalMoves(start).length, 20, 'Startpos should have 20 legal moves');

  // 2) Promotion FEN must generate all 4 promotion choices (=n, =b, =r, =q)
  const promo = parseBoardState('6k1/4Ppp1/7p/8/8/8/5PPP/R3R1K1 w - - 0 1');
  const promoMoves = generateAllLegalMoves(promo).filter((m) => m.uci.startsWith('e7e8'));
  assert.strictEqual(promoMoves.length, 4, 'e7e8 should have 4 promotion moves');

  // 3) En Passant legal move detection
  const epState = parseBoardState('4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1');
  assert.ok(isLegalMoveOnState(epState, 'e5d6'), 'En passant e5d6 should be legal');
  console.log('✓ Unit tests passed (board, move-gen, promotions, en passant)');
}

function runUciSession(commands, env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [UCI_BIN], { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`UCI exited with ${code}: ${stderr}`));
      resolve(stdout.split(/\r?\n/).filter(Boolean));
    });
    for (const cmd of commands) proc.stdin.write(`${cmd}\n`);
    proc.stdin.end();
  });
}

async function runLiveUciTests() {
  if (!ENGINE_BIN) {
    console.log('ℹ Skipping live UCI integration tests (set STOCKFISH_PATH=/path/to/stockfish to run them)');
    return;
  }

  // Test 1: Knight Underpromotion (=N) on 6k1/4Ppp1/7p/8/8/8/5PPP/R3R1K1 w - - 0 1
  const outPromo = await runUciSession([
    'uci',
    `setoption name PrimaryEngine value ${ENGINE_BIN}`,
    `setoption name VerifierEngine value ${ENGINE_BIN}`,
    'setoption name Threads value 2',
    'setoption name VerifyMoveTime value 80',
    'isready',
    'position fen 6k1/4Ppp1/7p/8/8/8/5PPP/R3R1K1 w - - 0 1',
    'go movetime 300',
    'quit',
  ]);
  const promoBest = outPromo.find((l) => l.startsWith('bestmove ')) || '';
  assert.ok(promoBest.startsWith('bestmove e7e8n'), `Expected e7e8n underpromotion, got: ${promoBest}`);
  console.log(`✓ Live UCI Knight Underpromotion passed: ${promoBest}`);

  // Test 2: Opening Bongcloud (2. Ke2) when Bongcloud=true
  const outBong = await runUciSession([
    'uci',
    `setoption name PrimaryEngine value ${ENGINE_BIN}`,
    `setoption name VerifierEngine value ${ENGINE_BIN}`,
    'setoption name Bongcloud value true',
    'isready',
    'position startpos moves e2e4 e7e5',
    'go movetime 150',
    'quit',
  ]);
  const bongBest = outBong.find((l) => l.startsWith('bestmove ')) || '';
  assert.ok(bongBest.startsWith('bestmove e1e2'), `Expected Bongcloud e1e2, got: ${bongBest}`);
  console.log(`✓ Live UCI Opening Bongcloud passed: ${bongBest}`);

  // Test 3: Flex-M1 chooses Pawn Checkmate (g6g7) over 4 different Queen Checkmates (Qf8#, Qe8#, Qg7#, Qh7#)
  const outFlex = await runUciSession([
    'uci',
    `setoption name PrimaryEngine value ${ENGINE_BIN}`,
    `setoption name VerifierEngine value ${ENGINE_BIN}`,
    'isready',
    'position fen 7k/5Q2/6P1/8/8/3B4/8/6K1 w - - 0 1',
    'go movetime 250',
    'quit',
  ]);
  const flexBest = outFlex.find((l) => l.startsWith('bestmove ')) || '';
  assert.ok(flexBest.startsWith('bestmove g6g7'), `Expected Flex Pawn M1 g6g7, got: ${flexBest}`);
  console.log(`✓ Live UCI Flex-M1 (Pawn# over 4 Queen#s) passed: ${flexBest}`);

  // Test 4: Anti-Theory Opening Dodge skips e2e4 / d2d4 / c2c4 / g1f3 on move 1
  const outAnti = await runUciSession([
    'uci',
    `setoption name PrimaryEngine value ${ENGINE_BIN}`,
    `setoption name VerifierEngine value ${ENGINE_BIN}`,
    'setoption name AntiTheory value true',
    'isready',
    'position startpos',
    'go movetime 350',
    'quit',
  ]);
  const antiBest = (outAnti.find((l) => l.startsWith('bestmove ')) || '').split(/\s+/)[1] || '';
  const commonOpenings = new Set(['e2e4', 'd2d4', 'c2c4', 'g1f3']);
  assert.ok(antiBest && !commonOpenings.has(antiBest), `Expected Anti-Theory move off e4/d4/c4/Nf3, got: ${antiBest}`);
  console.log(`✓ Live UCI Anti-Theory Opening Dodge passed: bestmove ${antiBest}`);
}

(async () => {
  try {
    runUnitTests();
    await runLiveUciTests();
    console.log('\nALL TESTS PASSED!');
  } catch (err) {
    console.error('TEST FAILED:', err);
    process.exit(1);
  }
})();
