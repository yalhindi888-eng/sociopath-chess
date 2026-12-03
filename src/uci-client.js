'use strict';

const { spawn } = require('child_process');

/**
 * Lightweight zero-dependency async UCI child-process controller.
 * Wraps any UCI chess engine (Jackal 2.0 MCTS, Stockfish, Patricia, Leela, etc.).
 */
class UciEngine {
  constructor(binaryPath, name = 'engine') {
    this.binaryPath = binaryPath;
    this.name = name;
    this.proc = null;
    this.buffer = '';
    this.options = new Set();
    this.idName = name;
    this.ready = false;
    this._waiters = [];
    this._search = null;
  }

  async start() {
    if (this.proc && this.ready) return;
    if (!this.binaryPath) {
      throw new Error(`Missing binary path for ${this.name}`);
    }
    this.proc = spawn(this.binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    this.proc.stderr.on('data', () => {});
    this.proc.on('exit', () => {
      this.proc = null;
      this.ready = false;
      if (this._search) {
        const s = this._search;
        this._search = null;
        s.reject(new Error(`${this.name} exited unexpectedly`));
      }
      for (const w of this._waiters.splice(0)) {
        w.reject(new Error(`${this.name} exited`));
      }
    });

    this.send('uci');
    await this._waitFor((line) => line === 'uciok', 15000);
    await this.isReady();
    this.ready = true;
  }

  send(cmd) {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${cmd}\n`);
  }

  hasOption(optName) {
    return this.options.has(optName.toLowerCase());
  }

  setOption(name, value) {
    if (!this.proc) return;
    if (!this.hasOption(name)) return;
    this.send(`setoption name ${name} value ${value}`);
  }

  async isReady() {
    this.send('isready');
    await this._waitFor((line) => line === 'readyok', 15000);
  }

  async newGame() {
    if (!this.proc) return;
    this.send('ucinewgame');
    await this.isReady();
  }

  stop() {
    if (this.proc && this._search) {
      this.send('stop');
    }
  }

  quit() {
    if (!this.proc) return;
    try {
      this.send('quit');
      setTimeout(() => {
        if (this.proc) {
          try { this.proc.kill('SIGKILL'); } catch {}
        }
      }, 300).unref();
    } catch {}
    this.proc = null;
    this.ready = false;
  }

  _waitFor(predicate, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this._waiters.indexOf(entry);
        if (idx >= 0) this._waiters.splice(idx, 1);
        reject(new Error(`${this.name} timed out waiting for UCI response`));
      }, timeoutMs);
      const entry = {
        predicate,
        resolve: (line) => { clearTimeout(timer); resolve(line); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      this._waiters.push(entry);
    });
  }

  _onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      this._handleLine(line);
    }
  }

  _handleLine(line) {
    if (line.startsWith('id name ')) {
      this.idName = line.slice(8).trim();
    } else if (line.startsWith('option name ')) {
      const m = /^option name (.+?)\s+type\b/.exec(line);
      if (m) this.options.add(m[1].trim().toLowerCase());
    }

    // Check waiters
    for (let i = 0; i < this._waiters.length; i++) {
      if (this._waiters[i].predicate(line)) {
        const w = this._waiters.splice(i, 1)[0];
        w.resolve(line);
        break;
      }
    }

    if (!this._search) return;

    if (line.startsWith('info ') && line.includes(' score ')) {
      const parsed = parseInfoLine(line);
      if (parsed) {
        this._search.linesMap.set(parsed.multipv, parsed);
        if (parsed.depth > this._search.maxDepth) this._search.maxDepth = parsed.depth;
        if (parsed.nodes) this._search.nodes = parsed.nodes;
        if (parsed.nps) this._search.nps = parsed.nps;
        if (this._search.onInfo) this._search.onInfo(line, parsed);
      }
    } else if (line.startsWith('bestmove ')) {
      const parts = line.split(/\s+/);
      const bestmove = parts[1] || '(none)';
      const ponder = parts[2] === 'ponder' && parts[3] ? parts[3] : null;
      const s = this._search;
      this._search = null;

      const lines = [...s.linesMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v);
      const top = lines[0] || null;
      s.resolve({
        bestmove,
        ponder,
        hint: bestmove,
        depth: s.maxDepth || (top ? top.depth : 0),
        nodes: s.nodes || (top ? top.nodes : 0),
        nps: s.nps || (top ? top.nps : 0),
        score: top ? top.score : null,
        pv: top ? top.pv : bestmove,
        lines,
      });
    }
  }

  /**
   * Run a UCI search on position (fen + moves) and return structured MultiPV result.
   * Includes a hard watchdog that sends `stop` if the engine overshoots movetime.
   */
  async search({ fen, moves = [], goCmd = 'go movetime 500', multipv = 1, onInfo = null, hardTimeoutMs = null }) {
    if (!this.ready) await this.start();

    if (this.hasOption('MultiPV')) {
      this.setOption('MultiPV', multipv);
    }

    const posBase = !fen || fen === 'startpos' ? 'position startpos' : `position fen ${fen}`;
    const posCmd = moves.length > 0 ? `${posBase} moves ${moves.join(' ')}` : posBase;
    this.send(posCmd);
    await this.isReady();

    let watchdogMs = hardTimeoutMs;
    if (!watchdogMs) {
      const mt = /movetime\s+(\d+)/.exec(goCmd);
      if (mt) watchdogMs = parseInt(mt[1], 10) + 1800;
    }

    return new Promise((resolve, reject) => {
      let timer = null;
      const cleanup = () => { if (timer) { clearTimeout(timer); timer = null; } };
      this._search = {
        linesMap: new Map(),
        maxDepth: 0,
        nodes: 0,
        nps: 0,
        onInfo,
        resolve: (val) => { cleanup(); resolve(val); },
        reject: (err) => { cleanup(); reject(err); },
      };
      if (watchdogMs && watchdogMs > 0) {
        timer = setTimeout(() => {
          if (this._search) {
            this.stop();
          }
        }, watchdogMs);
        if (timer.unref) timer.unref();
      }
      this.send(goCmd);
    });
  }
}

function parseInfoLine(line) {
  // Ignore upperbound/lowerbound partial updates if we already have exact scores? Keep simple and parse accurately.
  const tokens = line.split(/\s+/);
  let depth = 0;
  let multipv = 1;
  let nodes = 0;
  let nps = 0;
  let score = null;
  let pv = '';

  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'depth' && tokens[i + 1]) {
      depth = parseInt(tokens[++i], 10) || 0;
    } else if (t === 'multipv' && tokens[i + 1]) {
      multipv = parseInt(tokens[++i], 10) || 1;
    } else if (t === 'nodes' && tokens[i + 1]) {
      nodes = parseInt(tokens[++i], 10) || 0;
    } else if (t === 'nps' && tokens[i + 1]) {
      nps = parseInt(tokens[++i], 10) || 0;
    } else if (t === 'score' && tokens[i + 1] && tokens[i + 2]) {
      const kind = tokens[++i];
      const val = parseInt(tokens[++i], 10);
      if ((kind === 'cp' || kind === 'mate') && Number.isFinite(val)) {
        score = { type: kind, value: val };
      }
    } else if (t === 'pv') {
      pv = tokens.slice(i + 1).join(' ');
      break;
    }
  }
  if (!score) return null;
  const hint = pv ? pv.split(/\s+/)[0] : '';
  return { multipv, depth, nodes, nps, score, hint, pv };
}

module.exports = { UciEngine, parseInfoLine };
