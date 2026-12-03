'use strict';

const {
  START_FEN,
  SAC_PIECE_VAL,
  SAC_PIECE_NAME,
  parseBoardState,
  zobristFromState,
  findMinAttackerVal,
  findKingCoords,
  isLegalMoveOnState,
  generateAllLegalMoves,
  formatScore,
} = require('./board');

// Ultra-common human opening mainlines on plies 0-2 so Anti-Theory drags opponents
// out of memorized Italian/Sicilian/French/Caro-Kann/QGD theory right from move 1.
const COMMON_HUMAN_OPENING_MOVES = {
  0: new Set(['e2e4', 'd2d4', 'c2c4', 'g1f3']),
  1: new Set(['e7e5', 'c7c5', 'e7e6', 'c7c6', 'd7d5', 'g8f6']),
  2: new Set(['g1f3', 'd2d4', 'b1c3', 'c2c4', 'f1c4', 'f1b5']),
};

function promoteChoice(result, uci, scoreObj, pv, maxReturnLines, extras) {
  const topLine = {
    multipv: 1,
    depth: result.depth,
    score: scoreObj,
    hint: uci,
    pv: pv || uci,
  };
  result.bestmove = uci;
  result.hint = uci;
  result.ponder = (pv || uci).split(/\s+/)[1] || null;
  result.pv = pv || uci;
  result.score = scoreObj;
  result.lines = [topLine, ...(result.lines || []).filter((l) => (l.hint || '') !== uci)]
    .slice(0, Math.max(1, maxReturnLines))
    .map((l, idx) => ({ ...l, multipv: idx + 1 }));
  Object.assign(result, extras);
  return result;
}

/**
 * Anti-Theory Opening Dodge (moves 1-6):
 * Uses optional Polyglot book weights + common human opening table to steer humans
 * OUT of memorized theory while strictly staying within `maxLossCp` of #1 (default 48cp).
 */
function applyAntiTheory(result, fen, moves, opts = {}) {
  const { book = null, maxReturnLines = 3, maxLossCp = 48 } = opts;
  if (!result || !Array.isArray(result.lines) || result.lines.length < 2) return result;
  const moveArr = moves || [];
  const state = parseBoardState(fen === 'startpos' ? START_FEN : fen, moveArr);
  if (!state || state.ply > 12 || (state.pieceCount || 0) < 28) {
    result.lines = result.lines.slice(0, Math.max(1, maxReturnLines));
    return result;
  }

  const weightMap = new Map();
  if (book && book.loaded) {
    const bookInfo = book.lookupCandidates(fen === 'startpos' ? START_FEN : fen, moveArr, { limit: 25 });
    if (bookInfo && Array.isArray(bookInfo.candidates)) {
      for (const c of bookInfo.candidates) {
        if (c && c.uci) weightMap.set(c.uci, c.weight || 0);
      }
    }
  }

  const commonSet = COMMON_HUMAN_OPENING_MOVES[state.ply] || null;
  if (!commonSet && weightMap.size === 0) {
    result.lines = result.lines.slice(0, Math.max(1, maxReturnLines));
    return result;
  }

  const theoryScore = (uci) => {
    const bookW = weightMap.has(uci) ? weightMap.get(uci) : 0;
    const humanW = commonSet && commonSet.has(uci) ? 180 : 0;
    return bookW + humanW;
  };
  const scoreCp = (l) => {
    if (!l || !l.score) return -99999;
    if (l.score.type === 'mate') return l.score.value > 0 ? 10000 : -10000;
    return Number.isFinite(l.score.value) ? l.score.value : -99999;
  };

  const topLine = result.lines[0];
  const bestCp = scoreCp(topLine);
  const minAllowedCp = Math.max(bestCp - maxLossCp, -50);
  const soundLines = result.lines.filter((l) => {
    const uci = l.hint || (l.pv || '').split(/\s+/)[0];
    return uci && scoreCp(l) >= minAllowedCp;
  });

  if (soundLines.length >= 2) {
    const ranked = [...soundLines].sort((a, b) => {
      const ua = a.hint || (a.pv || '').split(/\s+/)[0];
      const ub = b.hint || (b.pv || '').split(/\s+/)[0];
      const wa = theoryScore(ua);
      const wb = theoryScore(ub);
      if (wa !== wb) return wa - wb;
      return scoreCp(b) - scoreCp(a);
    });
    const chosen = ranked[0];
    const chosenUci = chosen.hint || (chosen.pv || '').split(/\s+/)[0];
    const topUci = topLine.hint || (topLine.pv || '').split(/\s+/)[0];
    if (chosenUci && chosenUci !== topUci && theoryScore(chosenUci) < theoryScore(topUci)) {
      const reordered = [chosen, ...result.lines.filter((l) => l !== chosen)]
        .slice(0, Math.max(1, maxReturnLines))
        .map((l, idx) => ({ ...l, multipv: idx + 1 }));
      const pvParts = (chosen.pv || chosenUci).split(/\s+/);
      result.bestmove = chosenUci;
      result.hint = chosenUci;
      result.ponder = pvParts[1] || null;
      result.pv = chosen.pv || chosenUci;
      result.score = chosen.score || result.score;
      result.lines = reordered;
      result.sociopathMode = 'anti_theory';
      result.sociopathLabel = `Anti-Theory Dodge (skipped ${topUci})`;
      return result;
    }
  }
  result.lines = result.lines.slice(0, Math.max(1, maxReturnLines));
  return result;
}

/**
 * Complete Stockfish-Verified Sociopath Disrespect Engine:
 *  1) Optional Opening Bongcloud (2. Ke2 / 2... Ke7)
 *  2) Flex-Checkmate Priority (En Passant# > Castling# > =N/#B# > Pawn# > Knight# > Discovered King# > Bishop# > Rook# > Queen#)
 *  3) Never-Queen Underpromotion (=N first, then =B — Stockfish-verified 100% winning)
 *  4) Highest-Value Piece Sacrifice (Queen > Rook > Minor — Stockfish-verified 100% winning)
 *  5) Zugzwang Cage (exact 1 legal opponent reply, never stalemate, never mate-stalling)
 *  6) Cold Shoulder ("Ignore Your Threat" — quiet safe wing pawn push while a piece is attacked)
 *  7) Disrespectful King March (steps King closer to opponent King while crushing)
 */
async function applySociopathModes(result, fen, moves, verifierEngine, opts = {}) {
  const {
    maxReturnLines = 3,
    bongcloud = false,
    minWinCp = 550,
    verifyMoveTime = 100,
    onLog = null,
  } = opts;

  if (!result || !Array.isArray(result.lines) || result.lines.length < 1) return result;
  const moveArr = moves || [];
  const normFen = fen === 'startpos' ? START_FEN : fen;
  const state = parseBoardState(normFen, moveArr);
  if (!state) return result;
  const mover = state.turn;
  const opp = mover === 'w' ? 'b' : 'w';
  const log = (msg) => { if (onLog) onLog(msg); };

  // ---- MODE 1: Optional Opening Bongcloud (only in real openings: pieceCount >= 30 + King on e1/e8!) ----
  const homeR = mover === 'w' ? 0 : 7;
  const pawnR = mover === 'w' ? 1 : 6;
  const ownKing = mover === 'w' ? 'K' : 'k';
  const ownPawn = mover === 'w' ? 'P' : 'p';
  const isOpeningBongcloudPos = (state.pieceCount || 0) >= 30 && state.board[homeR][4] === ownKing;
  if (bongcloud && isOpeningBongcloudPos && (state.ply === 0 || state.ply === 1) && state.board[pawnR][4] === ownPawn) {
    const setupTargets = mover === 'w' ? ['e2e4', 'e2e3'] : ['e7e5', 'e7e6'];
    for (const sUci of setupTargets) {
      if (isLegalMoveOnState(state, sUci)) {
        const sc = { type: 'cp', value: mover === 'w' ? 20 : -20 };
        log(`[sociopath] Bongcloud Setup (${sUci})`);
        return promoteChoice(result, sUci, sc, sUci, maxReturnLines, {
          sociopathMode: 'bongcloud',
          sociopathLabel: 'Bongcloud Setup',
        });
      }
    }
  }
  if (bongcloud && isOpeningBongcloudPos && (state.ply === 2 || state.ply === 3)) {
    const bongTargets = mover === 'w' ? ['e1e2', 'e1d2', 'e1f2'] : ['e8e7', 'e8d7', 'e8f7'];
    for (const bUci of bongTargets) {
      if (isLegalMoveOnState(state, bUci)) {
        const sc = { type: 'cp', value: -120 };
        log(`[sociopath] Opening Bongcloud (${bUci})`);
        return promoteChoice(result, bUci, sc, bUci, maxReturnLines, {
          sociopathMode: 'bongcloud',
          sociopathLabel: 'Opening Bongcloud',
        });
      }
    }
  }

  const topLine = result.lines[0];
  const topScore = topLine && topLine.score;
  if (!topScore) return result;
  const topIsMate = topScore.type === 'mate' && topScore.value > 0;
  const topCp = topScore.type === 'cp' ? topScore.value : (topIsMate ? 10000 : -10000);

  // ---- MODE 2: Flex-Checkmate Priority (scans ALL legal M1 checkmates!) ----
  if (topIsMate && topScore.value <= 2) {
    const allLegals = generateAllLegalMoves(state);
    let bestMate = null;
    for (const mv of allLegals) {
      const oppK = findKingCoords(mv.sim.board, opp);
      if (!oppK || findMinAttackerVal(mv.sim.board, oppK[0], oppK[1], mover) >= 99) continue;
      const oppReplies = generateAllLegalMoves(mv.sim, 1);
      if (oppReplies.length !== 0) continue;
      let flexRank = 100;
      let flexName = 'Queen Checkmate';
      if (mv.ep) { flexRank = 1000; flexName = 'En Passant Checkmate'; }
      else if (mv.castle) { flexRank = 900; flexName = 'Castling Checkmate'; }
      else if (mv.promo === 'n') { flexRank = 850; flexName = 'Knight Underpromo Checkmate'; }
      else if (mv.promo === 'b') { flexRank = 820; flexName = 'Bishop Underpromo Checkmate'; }
      else if (mv.piece === 'p') { flexRank = 700; flexName = 'Pawn Checkmate'; }
      else if (mv.piece === 'n') { flexRank = 600; flexName = 'Knight Checkmate'; }
      else if (mv.piece === 'k') { flexRank = 550; flexName = 'King-Assisted Discovered Checkmate'; }
      else if (mv.piece === 'b') { flexRank = 450; flexName = 'Bishop Checkmate'; }
      else if (mv.piece === 'r') { flexRank = 300; flexName = 'Rook Checkmate'; }
      if (!bestMate || flexRank > bestMate.flexRank) {
        bestMate = { uci: mv.uci, flexRank, flexName };
      }
    }
    if (bestMate) {
      const m1Score = { type: 'mate', value: 1 };
      const isFlex = bestMate.flexRank >= 450 || bestMate.uci !== result.bestmove;
      if (isFlex) {
        log(`[sociopath] Flex M1: ${bestMate.flexName} (${bestMate.uci})`);
        return promoteChoice(result, bestMate.uci, m1Score, bestMate.uci, maxReturnLines, {
          sociopathMode: 'flex_mate',
          sociopathLabel: bestMate.flexName,
        });
      }
      return result;
    }
  }

  // Never delay an immediate M1, risk 50-move draw, or trigger without decisive win!
  if (topIsMate && topScore.value === 1) return result;
  if (!topIsMate && topCp < Math.max(650, minWinCp + 100)) return result;
  if (!verifierEngine || state.halfmove >= 58) return result;

  const verifyWithSf = async (uci, reqCp = minWinCp) => {
    try {
      const sfRes = await verifierEngine.search({
        fen: normFen,
        moves: [...moveArr, uci],
        goCmd: `go movetime ${verifyMoveTime}`,
        multipv: 1,
      });
      if (!sfRes) return null;
      if (sfRes.bestmove === '(none)') {
        const simAfter = isLegalMoveOnState(state, uci);
        const oppK = simAfter ? findKingCoords(simAfter.board, opp) : null;
        const isCheckmate = Boolean(oppK && findMinAttackerVal(simAfter.board, oppK[0], oppK[1], mover) < 99);
        return isCheckmate
          ? { still100Win: true, score: { type: 'mate', value: 1 }, pv: uci }
          : { still100Win: false }; // Reject stalemate!
      }
      if (!sfRes.score) return null;
      const oppScore = sfRes.score;
      if (oppScore.type === 'mate') {
        if (oppScore.value < 0) {
          const jScore = { type: 'mate', value: Math.abs(oppScore.value) };
          return { still100Win: true, score: jScore, pv: `${uci} ${sfRes.pv || ''}`.trim() };
        }
        return { still100Win: false };
      }
      const myCp = -oppScore.value;
      return {
        still100Win: myCp >= reqCp,
        score: { type: 'cp', value: myCp },
        pv: `${uci} ${sfRes.pv || ''}`.trim(),
      };
    } catch {
      return null;
    }
  };

  const allLegals = generateAllLegalMoves(state);
  const nonRepeatLegals = allLegals.filter((mv) => (state.seenHashes.get(zobristFromState(mv.sim)) || 0) === 0);

  // ---- MODE 3: Never-Queen Policy (Knight =N first, then Bishop =B) ----
  const underPromos = nonRepeatLegals
    .filter((mv) => mv.promo === 'n' || mv.promo === 'b')
    .sort((a, b) => ((a.promo === 'n' ? 0 : 1) - (b.promo === 'n' ? 0 : 1)) || ((b.cap ? 1 : 0) - (a.cap ? 1 : 0)));
  for (const up of underPromos.slice(0, 2)) {
    const check = await verifyWithSf(up.uci, minWinCp);
    if (check && check.still100Win) {
      const label = up.promo === 'n' ? 'Knight Underpromotion' : 'Bishop Underpromotion';
      log(`[sociopath] ${label} (${up.uci}) verified by Stockfish (${formatScore(check.score)})`);
      return promoteChoice(result, up.uci, check.score, check.pv, maxReturnLines, {
        sociopathMode: 'underpromo',
        sociopathLabel: label,
      });
    }
  }

  // ---- MODE 4: Highest-Value Piece Sacrifice (Queen > Rook > Minor) ----
  const sacCandidates = [];
  for (const mv of nonRepeatLegals) {
    const movedVal = SAC_PIECE_VAL[mv.piece] || 0;
    if (movedVal < 3) continue;
    const capVal = mv.cap ? (SAC_PIECE_VAL[mv.cap] || 0) : 0;
    const netSac = movedVal - capVal;
    if (netSac <= 0) continue;
    const tf = mv.uci.charCodeAt(2) - 97;
    const tr = parseInt(mv.uci[3], 10) - 1;
    const minOppAtt = findMinAttackerVal(mv.sim.board, tr, tf, opp);
    if (minOppAtt >= 99) continue;
    const minFriendDef = findMinAttackerVal(mv.sim.board, tr, tf, mover);
    if (!(minOppAtt < movedVal || minFriendDef === 99)) continue;
    const oppK = findKingCoords(mv.sim.board, opp);
    const givesCheck = oppK ? findMinAttackerVal(mv.sim.board, oppK[0], oppK[1], mover) < 99 : false;
    sacCandidates.push({
      uci: mv.uci,
      pieceVal: movedVal,
      netSac,
      pieceName: SAC_PIECE_NAME[mv.piece] || 'piece',
      givesCheck,
      capVal,
    });
  }
  sacCandidates.sort((a, b) =>
    (b.pieceVal - a.pieceVal) || (b.givesCheck - a.givesCheck) || (b.netSac - a.netSac) || (b.capVal - a.capVal)
  );
  const sacProbe = [];
  const seenTiers = { 9: 0, 5: 0, 3: 0 };
  for (const sm of sacCandidates) {
    const cap = sm.pieceVal === 9 ? 2 : 1;
    if ((seenTiers[sm.pieceVal] || 0) < cap) {
      sacProbe.push(sm);
      seenTiers[sm.pieceVal] = (seenTiers[sm.pieceVal] || 0) + 1;
    }
    if (sacProbe.length >= 4) break;
  }
  for (const cand of sacProbe) {
    const check = await verifyWithSf(cand.uci, minWinCp);
    if (check && check.still100Win) {
      const capName = cand.pieceName.charAt(0).toUpperCase() + cand.pieceName.slice(1);
      log(`[sociopath] ${capName} Sacrifice (${cand.uci}) verified by Stockfish (${formatScore(check.score)})`);
      return promoteChoice(result, cand.uci, check.score, check.pv, maxReturnLines, {
        sociopathMode: 'sacrifice',
        sociopathLabel: `Sociopath ${capName} Sacrifice`,
      });
    }
  }

  // ---- MODES 5, 6, 7: Anti-mate-stall & 50-move guards ----
  // Once we have a short forced mate (<= M5) or >= 24 quiet halfmoves, stop trolling and finish the game!
  if (topIsMate && topScore.value <= 5) return result;
  if (!topIsMate && topCp < Math.max(700, minWinCp + 150)) return result;
  if (state.halfmove >= 24) return result;

  const mateNotStalled = (check) => {
    if (!check || !check.still100Win) return false;
    if (topIsMate) {
      return check.score && check.score.type === 'mate' && check.score.value > 0 && check.score.value <= topScore.value + 2;
    }
    return true;
  };

  // ---- MODE 5: Zugzwang Cage (leaves opponent with EXACTLY 1 legal move!) ----
  let zugzwangCand = null;
  for (const mv of nonRepeatLegals) {
    const oppReplies = generateAllLegalMoves(mv.sim, 2);
    if (oppReplies.length === 1) {
      const oppK = findKingCoords(mv.sim.board, opp);
      const isCheck = oppK ? findMinAttackerVal(mv.sim.board, oppK[0], oppK[1], mover) < 99 : false;
      if (!zugzwangCand || (!isCheck && zugzwangCand.isCheck)) {
        zugzwangCand = { uci: mv.uci, isCheck };
        if (!isCheck) break;
      }
    }
  }
  if (zugzwangCand && zugzwangCand.uci !== result.bestmove) {
    const check = await verifyWithSf(zugzwangCand.uci, Math.max(650, minWinCp + 100));
    if (mateNotStalled(check)) {
      log(`[sociopath] Zugzwang Cage (${zugzwangCand.uci} — 1 legal reply) verified by Stockfish (${formatScore(check.score)})`);
      return promoteChoice(result, zugzwangCand.uci, check.score, check.pv, maxReturnLines, {
        sociopathMode: 'zugzwang',
        sociopathLabel: 'Zugzwang Cage (1 Legal Move)',
      });
    }
  }

  // ---- MODE 6: Cold Shoulder ("Ignore Your Threat") ----
  let anyPieceAttacked = false;
  for (let r = 0; r < 8 && !anyPieceAttacked; r++) {
    for (let f = 0; f < 8; f++) {
      const ch = state.board[r][f];
      if (!ch) continue;
      const own = mover === 'w' ? (ch >= 'A' && ch <= 'Z') : (ch >= 'a' && ch <= 'z');
      if (own && (SAC_PIECE_VAL[ch.toLowerCase()] || 0) >= 3 && findMinAttackerVal(state.board, r, f, opp) < 99) {
        anyPieceAttacked = true;
        break;
      }
    }
  }
  if (anyPieceAttacked) {
    const wingPawns = nonRepeatLegals.filter((mv) => {
      if (mv.piece !== 'p' || mv.cap || mv.promo) return false;
      const file = mv.uci.charCodeAt(0) - 97;
      const tr = parseInt(mv.uci[3], 10) - 1;
      return (file === 0 || file === 7 || file === 1 || file === 6) && findMinAttackerVal(mv.sim.board, tr, file, opp) >= 99;
    });
    if (wingPawns.length > 0) {
      const check = await verifyWithSf(wingPawns[0].uci, Math.max(750, minWinCp + 200));
      if (mateNotStalled(check)) {
        log(`[sociopath] Cold Shoulder (${wingPawns[0].uci} — ignored threat) verified by Stockfish (${formatScore(check.score)})`);
        return promoteChoice(result, wingPawns[0].uci, check.score, check.pv, maxReturnLines, {
          sociopathMode: 'cold_shoulder',
          sociopathLabel: 'Cold Shoulder (Ignored Threat)',
        });
      }
    }
  }

  // ---- MODE 7: Disrespectful King March ----
  const ownK = findKingCoords(state.board, mover);
  const oppK = findKingCoords(state.board, opp);
  if (ownK && oppK) {
    const curDist = Math.abs(ownK[0] - oppK[0]) + Math.abs(ownK[1] - oppK[1]);
    const kingSteps = nonRepeatLegals
      .filter((mv) => mv.piece === 'k' && !mv.castle)
      .map((mv) => {
        const tf = mv.uci.charCodeAt(2) - 97;
        const tr = parseInt(mv.uci[3], 10) - 1;
        const nextDist = Math.abs(tr - oppK[0]) + Math.abs(tf - oppK[1]);
        const forward = mover === 'w' ? (tr - ownK[0]) : (ownK[0] - tr);
        return { uci: mv.uci, gain: curDist - nextDist, forward };
      })
      .filter((k) => k.gain > 0 || k.forward > 0)
      .sort((a, b) => (b.gain - a.gain) || (b.forward - a.forward));
    if (kingSteps.length > 0) {
      const check = await verifyWithSf(kingSteps[0].uci, Math.max(650, minWinCp + 100));
      if (mateNotStalled(check)) {
        log(`[sociopath] Disrespectful King March (${kingSteps[0].uci}) verified by Stockfish (${formatScore(check.score)})`);
        return promoteChoice(result, kingSteps[0].uci, check.score, check.pv, maxReturnLines, {
          sociopathMode: 'king_march',
          sociopathLabel: 'Disrespectful King March',
        });
      }
    }
  }

  return result;
}

module.exports = {
  applyAntiTheory,
  applySociopathModes,
};
