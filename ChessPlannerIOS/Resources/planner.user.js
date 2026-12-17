/* =====================================================================
 * Zug-Planer
 *  - Kern-Logik (Core, Engine, Planner) hat keinen DOM-Zugriff und ist testbar
 *  - UI + Brett-Auslesen ganz unten
 *  - In laufenden Partien gegen Menschen ist das Script absichtlich aus.
 * ===================================================================== */

/* iOS-App: Die Engine läuft NICHT in der chess.com-Seite, sondern in einem eigenen,
 * App-internen WebView (Stockfish 19 Lite WASM). Dieses Script spricht per
 * window.webkit.messageHandlers.zpEngine mit der App; Antworten kommen über window.__zpEngine. */

/* ---------------------------------------------------------------------
 * Core: reine Funktionen
 * ------------------------------------------------------------------- */
const Core = {
  sqName(file, rank) { return 'abcdefgh'[file - 1] + rank; },

  placementFromPieces(pieces) {
    const grid = Array.from({ length: 8 }, () => Array(8).fill(''));
    for (const p of pieces) {
      grid[8 - p.rank][p.file - 1] = p.color === 'w' ? p.type.toUpperCase() : p.type;
    }
    return grid.map(row => {
      let s = '', n = 0;
      for (const c of row) {
        if (c) { if (n) { s += n; n = 0; } s += c; } else n++;
      }
      return n ? s + n : s;
    }).join('/');
  },

  placementOf(fen) { return fen.split(' ')[0]; },
  fenKey(fen) { return fen.split(' ').slice(0, 4).join(' '); },

  rows(placement) {
    return placement.split('/').map(r => r.replace(/\d/g, d => '.'.repeat(+d)));
  },

  castlingFromPlacement(placement) {
    const r = Core.rows(placement);
    let s = '';
    if (r[7][4] === 'K' && r[7][7] === 'R') s += 'K';
    if (r[7][4] === 'K' && r[7][0] === 'R') s += 'Q';
    if (r[0][4] === 'k' && r[0][7] === 'r') s += 'k';
    if (r[0][4] === 'k' && r[0][0] === 'r') s += 'q';
    return s || '-';
  },

  // Wer am Zug ist, ergibt sich aus der Farbe der Figur auf dem zuletzt markierten Feld.
  inferTurn(pieces, highlightSquares) {
    const at = new Map(pieces.map(p => [Core.sqName(p.file, p.rank), p]));
    for (const sq of highlightSquares) {
      const p = at.get(sq);
      if (p) return p.color === 'w' ? 'b' : 'w';
    }
    return 'w';
  },

  initGame(pieces, highlightSquares) {
    const placement = Core.placementFromPieces(pieces);
    const turn = Core.inferTurn(pieces, highlightSquares);
    const fen = `${placement} ${turn} ${Core.castlingFromPlacement(placement)} - 0 1`;
    const g = new Chess();
    return g.load(fen) ? g : null;
  },

  moveObj(m) { return { from: m.from, to: m.to, promotion: m.promotion }; },

  // Sucht den legalen Zug (bzw. 2 Halbzüge), der zur gelesenen Brettstellung führt.
  findMoveSeq(game, placement) {
    for (const m1 of game.moves({ verbose: true })) {
      game.move(Core.moveObj(m1));
      const ok = Core.placementOf(game.fen()) === placement;
      game.undo();
      if (ok) return [m1];
    }
    for (const m1 of game.moves({ verbose: true })) {
      game.move(Core.moveObj(m1));
      for (const m2 of game.moves({ verbose: true })) {
        game.move(Core.moveObj(m2));
        const ok = Core.placementOf(game.fen()) === placement;
        game.undo();
        if (ok) { game.undo(); return [m1, m2]; }
      }
      game.undo();
    }
    return null;
  },

  uciOf(m) { return m.from + m.to + (m.promotion || ''); },

  sanOf(fen, uci) {
    const g = new Chess(fen);
    const m = g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    return m ? m.san : uci;
  },

  formatPv(fen, moves, max) {
    const g = new Chess(fen);
    const parts = fen.split(' ');
    let turn = parts[1];
    let num = parseInt(parts[5], 10) || 1;
    const out = [];
    for (const u of moves.slice(0, max)) {
      const m = g.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      if (!m) break;
      if (turn === 'w') out.push(`${num}. ${m.san}`);
      else { out.push(out.length ? m.san : `${num}… ${m.san}`); num++; }
      turn = turn === 'w' ? 'b' : 'w';
    }
    return out.join(' ');
  },

  // Simuliert eine einstellbare Zugqualität: 100 % = bester Engine-Zug,
  // niedrigere Werte erlauben zunehmend größere Bewertungsverluste.
  accuracyPick(fen, lines, accuracy) {
    if (!lines || !lines.length) return null;
    const pct = Math.max(0, Math.min(100, Number(accuracy) || 0));
    if (pct >= 100 || lines.length === 1) return lines[0].pv[0];
    const best = Core.cpOf(lines[0].score);
    const maxLoss = 600 * Math.pow(1 - pct / 100, 2);
    const eligible = lines.filter(l => best - Core.cpOf(l.score) <= maxLoss);
    const pool = eligible.length ? eligible : [lines[0]];
    const rnd = Core.rng(fen + '|accuracy|' + pct);
    return pool[Math.floor(rnd() * pool.length)].pv[0];
  },

  rng(seed) {
    let h = 1779033703 ^ seed.length;
    for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
    let a = h >>> 0;
    return () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  },

  /* ---- Premove: nur "sicher", wenn der Zug nach JEDER Gegner-Antwort noch möglich ist
   *      (gleiche Figur, gleiches Schlagen) – bewertet wird er separat per Engine. ---- */
  premoveStillLegal(fen, uci) {
    const g = new Chess(fen);
    let sig = null;
    for (const r of g.moves({ verbose: true })) {
      g.move(r);
      const x = g.moves({ verbose: true }).find(m => m.from === uci.slice(0, 2) && m.to === uci.slice(2, 4) && (m.promotion || '') === (uci[4] || ''));
      g.undo();
      if (!x) return false;
      const s = x.piece + '|' + (x.captured || '');
      if (sig === null) sig = s; else if (sig !== s) return false;
    }
    return sig !== null;
  },

  parseInfo(line) {
    const sc = /\bscore (cp|mate) (-?\d+)(?: (lowerbound|upperbound))?/.exec(line);
    const pv = / pv (.+)$/.exec(line);
    if (!sc || !pv || sc[3]) return null;
    const d = /\bdepth (\d+)/.exec(line);
    const mp = /\bmultipv (\d+)/.exec(line);
    return {
      depth: d ? +d[1] : 0,
      multipv: mp ? +mp[1] : 1,
      score: sc[1] === 'cp' ? { cp: +sc[2] } : { mate: +sc[2] },
      pv: pv[1].trim().split(/\s+/),
    };
  },

  negate(s) { return s.mate !== undefined ? { mate: -s.mate } : { cp: -s.cp }; },
  cpOf(s) { return s.mate !== undefined ? Math.sign(s.mate) * (10000 - Math.abs(s.mate) * 10) : s.cp; },
  clamp(cp) { return Math.max(-1500, Math.min(1500, cp)); },

  fmtScore(s) {
    if (s.mate !== undefined) return (s.mate > 0 ? '+' : '−') + 'M' + Math.abs(s.mate);
    const v = s.cp / 100;
    return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1);
  },

  classify(loss, isBest) {
    if (isBest) return { key: 'best', label: 'Bester Zug', color: '#5fd068' };
    if (loss <= 20) return { key: 'great', label: 'Sehr gut', color: '#9bd45a' };
    if (loss <= 50) return { key: 'good', label: 'Gut', color: '#d2d24f' };
    if (loss <= 100) return { key: 'inacc', label: 'Ungenauigkeit', color: '#f0c050' };
    if (loss <= 250) return { key: 'mistake', label: 'Fehler', color: '#ec8a3a' };
    return { key: 'blunder', label: 'Patzer', color: '#e05252' };
  },
};

/* ---------------------------------------------------------------------
 * Engine: Stockfish WASM in einem Web Worker, UCI-Protokoll
 * ------------------------------------------------------------------- */
class Engine {
  constructor(opts) {
    this.loadSrc = opts.loadSrc;
    this.factory = opts.factory;
    this.onStatus = opts.onStatus || (() => {});
    this.w = null;
    this.ready = false;
    this.error = null;
    this.job = null;
    this.queue = null;
    this._uciok = null;
  }

  async start() {
    try {
      const src = await this.loadSrc();
      this.w = this.factory(src);
      this.w.onmessage = e => this._onLine(String(e && e.data !== undefined ? e.data : e));
      this.w.onerror = e => this._fail(e && e.message ? e.message : 'Engine-Fehler');
      this.w.onrestart = () => this.restart();
      await new Promise((resolve, reject) => {
        this._uciok = resolve;
        this._send('uci');
        setTimeout(() => reject(new Error('Engine antwortet nicht')), 25000);
      });
      this.ready = true;
      this.onStatus();
      this._pump();
    } catch (e) {
      this._fail(e && e.message ? e.message : String(e));
    }
  }

  // Die App hat die Engine neu gestartet (z. B. nach Speicherdruck): Zustand zurücksetzen und neu starten.
  restart() {
    if (this.job) { const j = this.job; this.job = null; j.resolve(null); }
    this.ready = false;
    this.error = null;
    this.start();
  }

  _fail(msg) {
    this.error = msg;
    this.ready = false;
    if (this.queue) { this.queue.resolve(null); this.queue = null; }
    this.onStatus();
  }

  _send(cmd) { this.w.postMessage(cmd); }

  analyze(fen, { depth, multipv, movetime, onUpdate }) {
    return new Promise(resolve => {
      if (this.queue) this.queue.resolve(null);
      if (this.error) { resolve(null); return; }
      this.queue = { fen, depth, multipv, movetime, onUpdate, resolve, lines: {}, stopSent: false };
      this._pump();
    });
  }

  cancel() {
    if (this.queue) { this.queue.resolve(null); this.queue = null; }
    if (this.job && !this.job.stopSent) { this.job.stopSent = true; this._send('stop'); }
  }

  _pump() {
    if (!this.ready) return;
    if (this.job) {
      if (this.queue && !this.job.stopSent) { this.job.stopSent = true; this._send('stop'); }
      return;
    }
    if (!this.queue) return;
    const req = this.queue;
    this.queue = null;
    this.job = req;
    this._send(`setoption name MultiPV value ${req.multipv}`);
    this._send(`position fen ${req.fen}`);
    this._send(`go depth ${req.depth} movetime ${req.movetime}`);
  }

  _onLine(line) {
    if (line === 'uciok') { if (this._uciok) this._uciok(); return; }
    const job = this.job;
    if (!job) return;
    if (line.startsWith('bestmove')) {
      this.job = null;
      const best = line.split(' ')[1];
      const lines = Object.values(job.lines).sort((a, b) => a.multipv - b.multipv);
      job.resolve(job.stopSent ? null : {
        fen: job.fen,
        lines,
        best: !best || best === '(none)' ? null : best,
        depth: lines.length ? lines[0].depth : 0,
      });
      this._pump();
      return;
    }
    const info = Core.parseInfo(line);
    if (info && !job.stopSent) {
      job.lines[info.multipv] = info;
      if (job.onUpdate) job.onUpdate(Object.values(job.lines).sort((a, b) => a.multipv - b.multipv));
    }
  }
}

/* ---------------------------------------------------------------------
 * Planner: hält Partie-Zustand, steuert Analyse, bewertet deine Züge
 * ------------------------------------------------------------------- */
class Planner {
  constructor(engine, cfg, hooks) {
    this.engine = engine;
    this.cfg = cfg;
    this.hooks = hooks; // { render(view), onMistake(m) }
    this.reset();
  }

  reset() {
    this.game = null;
    this.cache = new Map();
    this.token = 0;
    if (this.engine) this.engine.cancel();
    this.view = {
      status: 'Warte auf Brett…', fen: null, turn: null, me: 'w', kind: 'bot',
      showFor: false, lines: [], depth: 0, thinking: false, revealed: false,
      stmScore: null, rating: null, over: null, premove: null,
    };
  }

  reveal() { this.view.revealed = true; this._render(); }
  _render() { this.hooks.render(this.view); }

  async onBoard({ pieces, highlights, flipped, kind }) {
    const v = this.view;
    const me = flipped ? 'b' : 'w';
    const placement = Core.placementFromPieces(pieces);
    v.kind = kind;
    v.status = '';

    let step = null;
    if (this.game) {
      if (Core.placementOf(this.game.fen()) === placement) {
        if (v.me !== me) { v.me = me; this._render(); }
        return;
      }
      const seq = Core.findMoveSeq(this.game, placement);
      if (seq) {
        step = { prevFen: this.game.fen(), first: seq[0], mover: seq[0].color, plies: seq.length };
        for (const m of seq) this.game.move(Core.moveObj(m));
      } else {
        this.game = null;
      }
    }
    if (!this.game) {
      this.game = Core.initGame(pieces, highlights);
      if (!this.game) { v.status = 'Stellung nicht lesbar'; this._render(); return; }
    }

    const fen = this.game.fen();
    const turn = this.game.turn();
    const token = ++this.token;
    const free = kind === 'analysis' || kind === 'finished';
    const mine = step && (step.mover === me || free);
    Object.assign(v, { fen, turn, me, revealed: false, lines: [], depth: 0, stmScore: null, over: null, premove: null });
    if (!step) v.rating = null;
    v.showFor = turn === me || free;

    if (this.game.game_over()) {
      v.thinking = false;
      v.over = this.game.in_checkmate() ? 'Schachmatt' : 'Remis';
      if (mine) this._rate(step, this.game.in_checkmate() ? 10000 : 0);
      this._render();
      return;
    }

    v.thinking = true;
    this._render();
    const res = await this.engine.analyze(fen, {
      multipv: v.showFor ? 5 : (this._wantPremove(kind) ? 3 : 1),
      depth: this.cfg.depth,
      movetime: this.cfg.movetime,
      onUpdate: lines => {
        if (token !== this.token) return;
        this.cache.set(Core.fenKey(fen), { lines, depth: lines[0].depth });
        v.lines = lines;
        v.depth = lines[0].depth;
        v.stmScore = lines[0].score;
        this._render();
      },
    });
    if (!res || token !== this.token) return;
    this.cache.set(Core.fenKey(fen), res);
    v.thinking = false;
    v.lines = res.lines;
    v.depth = res.depth;
    v.stmScore = res.lines.length ? res.lines[0].score : null;
    if (mine && res.lines.length) {
      const prev = this.cache.get(Core.fenKey(step.prevFen));
      const uci = Core.uciOf(step.first);
      const inPrev = prev && prev.lines.find(l => l.pv[0] === uci);
      if (inPrev) this._rate(step, Core.cpOf(inPrev.score));
      else if (step.plies === 1) this._rate(step, -Core.cpOf(res.lines[0].score));
      else v.rating = { unrated: 'Zu schnell gezogen – nicht bewertbar' };
    } else if (mine && !res.lines.length) {
      v.rating = null;
    }
    this._render();
    if (this._wantPremove(kind) && !v.showFor && res.lines.length) this._premove(token, fen, res.lines);
  }

  _wantPremove(kind) { return this.cfg.premove !== false && (kind === 'bot' || kind === 'friends'); }

  // Sicherer Premove: Der Zug muss nach JEDER möglichen Gegner-Antwort spielbar sein (gleiche Figur,
  // gleiches Schlagen) und nach den 3 wahrscheinlichsten Antworten höchstens 40 cp schlechter als
  // der beste Zug sein. Gibt es mehrere, gewinnt der mit dem kleinsten Durchschnittsverlust.
  async _premove(token, fen, oppLines) {
    const v = this.view;
    const replies = oppLines.slice(0, 3).map(l => l.pv[0]).filter(Boolean);
    if (!replies.length) return;
    const perReply = [];
    for (const r of replies) {
      const g = new Chess(fen);
      if (!g.move({ from: r.slice(0, 2), to: r.slice(2, 4), promotion: r[4] }) || g.game_over()) return;
      const res = await this.engine.analyze(g.fen(), { multipv: 4, depth: 10, movetime: 1500 });
      if (!res || token !== this.token || !res.lines.length) return;
      perReply.push({ fen: g.fen(), lines: res.lines });
    }
    const MAXLOSS = 40;
    let best = null;
    for (const cand of perReply[0].lines.map(l => l.pv[0])) {
      let sum = 0, ok = true;
      for (const pr of perReply) {
        const top = Core.clamp(Core.cpOf(pr.lines[0].score));
        const l = pr.lines.find(x => x.pv[0] === cand);
        const loss = l ? top - Core.clamp(Core.cpOf(l.score)) : Infinity;
        if (loss > MAXLOSS) { ok = false; break; }
        sum += loss;
      }
      if (ok && Core.premoveStillLegal(fen, cand) && (!best || sum < best.sum)) best = { uci: cand, sum };
    }
    if (!best) return;
    v.premove = { uci: best.uci, san: Core.sanOf(perReply[0].fen, best.uci) };
    this._render();
  }

  // playedCp: Stellungswert nach dem Zug aus Sicht des Ziehenden
  _rate(step, playedCp) {
    const v = this.view;
    const prev = this.cache.get(Core.fenKey(step.prevFen));
    if (!prev || !prev.lines.length || prev.depth < 6) {
      v.rating = { unrated: 'Zu schnell gezogen – keine Analyse davor' };
      return;
    }
    const best = prev.lines[0];
    const uci = Core.uciOf(step.first);
    const isBest = best.pv[0] === uci;
    const bestCp = Core.clamp(Core.cpOf(best.score));
    const loss = isBest ? 0 : Math.max(0, bestCp - Core.clamp(playedCp));
    const cls = Core.classify(loss, isBest);
    const san = Core.sanOf(step.prevFen, uci);
    const bestSan = Core.sanOf(step.prevFen, best.pv[0]);
    v.rating = {
      san, bestSan, cls, loss, isBest,
      bestEval: Core.fmtScore(best.score),
      playedEval: Core.fmtScore(Math.abs(playedCp) >= 9000 ? { mate: Math.sign(playedCp) * Math.round((10000 - Math.abs(playedCp)) / 10) } : { cp: playedCp }),
      mover: step.mover,
    };
    if (!isBest && loss >= 50) {
      this.hooks.onMistake({ fen: step.prevFen, played: san, best: bestSan, loss, ts: Date.now() });
    }
  }
}

/* ---------------------------------------------------------------------
 * Brett auslesen (chess.com DOM)
 * ------------------------------------------------------------------- */
const Board = {
  find() {
    return document.querySelector('wc-chess-board') ||
      document.querySelector('chess-board') ||
      document.querySelector('.board');
  },
  squareOf(el) {
    const s = /\bsquare-(\d)(\d)\b/.exec(typeof el.className === 'string' ? el.className : '');
    return s ? { file: +s[1], rank: +s[2] } : null;
  },
  readPieces(board) {
    const out = [];
    board.querySelectorAll('.piece').forEach(el => {
      const cls = typeof el.className === 'string' ? el.className : '';
      const m = /\b([wb])([pnbrqk])\b/.exec(cls);
      const sq = Board.squareOf(el);
      if (m && sq) out.push({ color: m[1], type: m[2], file: sq.file, rank: sq.rank });
    });
    return out;
  },
  readHighlights(board) {
    const out = [];
    board.querySelectorAll('.highlight').forEach(el => {
      const sq = Board.squareOf(el);
      if (sq) out.push(Core.sqName(sq.file, sq.rank));
    });
    return out;
  },
  valid(pieces) {
    const kings = pieces.filter(p => p.type === 'k');
    return kings.length === 2 && kings[0].color !== kings[1].color && pieces.length <= 32;
  },
  isFlipped(board) { return board.classList.contains('flipped'); },
};

/* ---------------------------------------------------------------------
 * Nur im Browser: Seitenmodus, Einstellungen, UI
 * ------------------------------------------------------------------- */
const Store = {
  get(key, def) {
    try {
      let v;
      if (typeof GM_getValue === 'function') v = GM_getValue(key);
      else v = localStorage.getItem('chessplanner:' + key);
      if (v === undefined || v === null || v === '') return def;
      return typeof v === 'string' && (v[0] === '{' || v[0] === '[') ? JSON.parse(v) : v;
    } catch (e) { return def; }
  },
  set(key, val) {
    try {
      const v = typeof val === 'string' ? val : JSON.stringify(val);
      if (typeof GM_setValue === 'function') GM_setValue(key, v);
      else localStorage.setItem('chessplanner:' + key, v);
    } catch (e) { /* ignorieren */ }
  },
};

let finishedLatch = null;
let friendMode = false; // wird beim Start aus den gespeicherten Einstellungen geladen
function isGameOver() {
  return !!document.querySelector(
    '.game-over-modal-container, .game-over-modal-content, .game-over-header-component, ' +
    '.game-review-buttons-component, .game-over-buttons-component, [data-cy="game-over-modal"]'
  );
}

function pageMode() {
  const p = location.pathname;
  if (/^\/play\/computer/.test(p)) return { active: true, kind: 'bot', label: 'Bot-Partie' };
  if (/^\/(analysis|explorer)/.test(p)) return { active: true, kind: 'analysis', label: 'Analyse' };
  if (/^\/(game|live|daily|play)(\/|$)/.test(p) || /^\/(events|tournament)/.test(p)) {
    // Der „beendet“-Latch gilt nur für URLs mit eigener Partie-ID. Auf /play/online o. Ä. bleibt die URL
    // bei der nächsten Partie gleich – dort darf ein alter Latch keine neue laufende Partie freischalten.
    const hasGameId = /\/(game|live|daily)\/(\w+\/)?\d{5,}/.test(p);
    if (!hasGameId && finishedLatch === p) finishedLatch = null;
    if ((hasGameId && finishedLatch === p) || isGameOver()) {
      if (hasGameId) finishedLatch = p;
      return { active: true, kind: 'finished', label: 'Beendete Partie' };
    }
    if (friendMode) return { active: true, kind: 'friends', label: 'Freunde-Modus' };
    return { active: false, reason: 'Pausiert: laufende Partie gegen Menschen. Mit Freunden (Absprache) unten „Freunde“ antippen.' };
  }
  return { active: false, reason: 'Auf dieser Seite aus.' };
}

function loadEngineSource() {
  // Die Engine liegt in der App. Es gibt keinen Download und keinen CDN-Zugriff zur Laufzeit.
  return Promise.resolve('NATIVE_STOCKFISH');
}

function makeWorker() {
  const mh = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.zpEngine;
  if (!mh) throw new Error('Native Engine-Brücke fehlt (läuft das Script in der App?)');
  const w = {
    onmessage: null, onerror: null, onrestart: null,
    postMessage(cmd) { mh.postMessage(String(cmd)); },
    terminate() {},
  };
  window.__zpEngine = {
    lines(arr) { if (w.onmessage) for (const l of arr) w.onmessage({ data: l }); },
    error(msg) { if (w.onerror) w.onerror({ message: String(msg) }); },
    restart() { if (w.onrestart) w.onrestart(); },
  };
  return w;
}

function bootUI() {
  const cfg = Object.assign({ depth: 14, movetime: 5000, arrow: true, hide: false, opp: false, accuracy: 100, premove: true, collapsed: false, x: null, y: null }, Store.get('zp_cfg', {}));
  const saveCfg = () => Store.set('zp_cfg', cfg);
  friendMode = !!cfg.friends;

  const css = `
  #zp{position:fixed;z-index:2147483000;width:min(250px,calc(100vw - 16px));max-height:72vh;display:flex;flex-direction:column;font:13px/1.35 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e8e8ec;background:rgba(22,22,27,.94);border:1px solid rgba(255,255,255,.12);border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.45);touch-action:manipulation;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-text-size-adjust:100%}
  #zp *{box-sizing:border-box}
  #zp-head{display:flex;align-items:center;gap:6px;padding:8px 9px;cursor:grab;touch-action:none;flex:none}
  #zp-dot{width:9px;height:9px;border-radius:50%;background:#777;flex:none}
  #zp-title{font-weight:600;flex:none}
  #zp-sub{flex:1;opacity:.8;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;text-align:right}
  #zp button{font:inherit;color:inherit;background:rgba(255,255,255,.1);border:0;border-radius:8px;padding:6px 10px;min-height:32px;cursor:pointer;-webkit-appearance:none;appearance:none}
  #zp button:active{background:rgba(255,255,255,.22)}
  #zp-body{padding:2px 10px 10px;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain}
  #zp-status{opacity:.75;margin-bottom:4px}
  #zp-best{font-size:20px;font-weight:700;letter-spacing:.2px}
  #zp-best small{font-size:11px;font-weight:400;opacity:.7;margin-left:4px}
  .zp-line{opacity:.8;margin-top:3px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
  .zp-line b{margin-right:4px}
  #zp-rate{margin-top:8px;padding:7px 8px;border-radius:8px;background:rgba(255,255,255,.06);border-left:4px solid #888}
  #zp-tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
  #zp-tools button.on{background:#2f6fd6}
  #zp-accuracyBox{margin-top:8px;padding:7px 8px;border-radius:8px;background:rgba(255,255,255,.06)}
  #zp-accuracyBox label{display:flex;justify-content:space-between;align-items:center}
  #zp-accuracyBox input[type=range]{width:100%;margin:8px 0 0;touch-action:pan-y}
  #zp-pre{margin:8px 10px 0;padding:6px 8px;border-radius:8px;background:#2f6fd6;color:#fff;font-weight:600;animation:zp-pop .25s ease-out}
  @keyframes zp-pop{from{transform:scale(.9);opacity:0}to{transform:scale(1);opacity:1}}
  #zp-mate{padding:6px 10px;font-weight:700;color:#0b1f0f;background:#5fd068;border-radius:0 0 11px 11px;text-align:center}
  #zp-mist{margin-top:8px;max-height:150px;overflow:auto;-webkit-user-select:text;user-select:text}
  #zp-mist a{color:#8ab4ff}
  #zp-mist div{padding:3px 0;border-bottom:1px solid rgba(255,255,255,.08)}
  `;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'zp';
  root.innerHTML = `
    <div id="zp-head"><span id="zp-dot"></span><span id="zp-title">♞ Planer</span><span id="zp-sub"></span><button id="zp-min" title="Ein-/Ausklappen">–</button></div>
    <div id="zp-body">
      <div id="zp-status"></div>
      <div id="zp-best"></div>
      <div id="zp-lines"></div>
      <div id="zp-pre" hidden></div>
      <div id="zp-rate" hidden></div>
      <div id="zp-tools">
        <button id="zp-t-arrow">Pfeil</button>
        <button id="zp-t-hide">Verdecken</button>
        <button id="zp-t-opp" title="Bester Zug des Gegners (rot)">Gegner</button>
        <button id="zp-t-friends" title="Nur wenn dein Gegner einverstanden ist">Freunde</button>
        <button id="zp-t-accuracy" title="Simulierte Genauigkeit des angezeigten Zuges">Genauigkeit</button>
        <button id="zp-t-pre" title="Sichere Premoves in Blau anzeigen">Premove</button>
        <button id="zp-t-depth"></button>
        <button id="zp-t-mist">Fehler</button>
      </div>
      <div id="zp-accuracyBox" hidden>
        <label><span>Zuggenauigkeit</span><b id="zp-accuracy-val"></b></label>
        <input type="range" id="zp-accuracy-range" min="0" max="100" step="1">
        <div class="zp-line">100 % = bester Engine-Zug · 0 % = deutlich schwächere Alternativen</div>
      </div>
      <div id="zp-mist" hidden></div>
    </div>
    <div id="zp-mate" hidden></div>`;
  document.body.appendChild(root);
  const $ = id => root.querySelector('#' + id);

  const place = () => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const w = root.offsetWidth || 232;
    let y = cfg.y;
    if (y === null) {
      // Erster Start: unter das Brett setzen, wenn dort Platz ist, sonst oben.
      const b = Board.find();
      const r = b && b.getBoundingClientRect();
      y = r && r.height > 50 && vh - r.bottom > 140 ? r.bottom + 8 : 70;
    }
    const x = cfg.x === null ? vw - w - 8 : cfg.x;
    root.style.left = Math.max(0, Math.min(vw - Math.min(w, 80), x)) + 'px';
    root.style.top = Math.max(0, Math.min(vh - 44, y)) + 'px';
  };
  place();
  window.addEventListener('resize', place);
  window.addEventListener('orientationchange', () => setTimeout(place, 250));

  // Verschieben per Maus/Touch am Kopf
  let drag = null;
  $('zp-head').addEventListener('pointerdown', e => {
    if (e.target.tagName === 'BUTTON') return;
    drag = { dx: e.clientX - root.offsetLeft, dy: e.clientY - root.offsetTop };
    e.currentTarget.setPointerCapture(e.pointerId);
  });
  $('zp-head').addEventListener('pointermove', e => {
    if (!drag) return;
    cfg.x = e.clientX - drag.dx;
    cfg.y = e.clientY - drag.dy;
    place();
  });
  const endDrag = () => { if (drag) { drag = null; saveCfg(); } };
  $('zp-head').addEventListener('pointerup', endDrag);
  $('zp-head').addEventListener('pointercancel', endDrag);

  // Pfeil über dem Brett
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('style', 'position:fixed;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:2147482000');
  svg.innerHTML = '<defs><marker id="zp-ah" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="2.6" markerHeight="2.6" orient="auto"><path d="M0 0L10 5L0 10z" fill="#3fb950"/></marker><marker id="zp-ah3" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="2.6" markerHeight="2.6" orient="auto"><path d="M0 0L10 5L0 10z" fill="#2f6fd6"/></marker><marker id="zp-ah2" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="2.6" markerHeight="2.6" orient="auto"><path d="M0 0L10 5L0 10z" fill="#e5484d"/></marker></defs><line id="zp-al3" stroke="#2f6fd6" stroke-opacity=".9" stroke-linecap="round" marker-end="url(#zp-ah3)" visibility="hidden"/><line id="zp-al2" stroke="#e5484d" stroke-opacity=".8" stroke-linecap="round" marker-end="url(#zp-ah2)" visibility="hidden"/><line id="zp-al" stroke="#3fb950" stroke-opacity=".8" stroke-linecap="round" marker-end="url(#zp-ah)" visibility="hidden"/>';
  document.body.appendChild(svg);
  const line = svg.querySelector('#zp-al');   // grün: dein bester Zug
  const line2 = svg.querySelector('#zp-al2'); // rot: bester Zug des Gegners
  let arrowUci = null;
  let arrowUci2 = null;
  let arrowUci3 = null;
  const line3 = svg.querySelector('#zp-al3'); // blau: sicherer Premove
  const drawArrow = () => {
    const board = Board.find();
    const one = (el, uci) => {
      if (!uci || !board || !cfg.arrow) { el.setAttribute('visibility', 'hidden'); return; }
      const r = board.getBoundingClientRect();
      const size = r.width / 8;
      const flipped = Board.isFlipped(board);
      const pt = sq => {
        const f = sq.charCodeAt(0) - 96, rk = +sq[1];
        return [r.left + (flipped ? 8 - f : f - 1) * size + size / 2, r.top + (flipped ? rk - 1 : 8 - rk) * size + size / 2];
      };
      const [x1, y1] = pt(uci.slice(0, 2));
      let [x2, y2] = pt(uci.slice(2, 4));
      const len = Math.hypot(x2 - x1, y2 - y1) || 1;
      x2 -= (x2 - x1) / len * size * 0.18;
      y2 -= (y2 - y1) / len * size * 0.18;
      el.setAttribute('x1', x1); el.setAttribute('y1', y1);
      el.setAttribute('x2', x2); el.setAttribute('y2', y2);
      el.setAttribute('stroke-width', size * 0.17);
      el.setAttribute('visibility', 'visible');
    };
    one(line3, arrowUci3);
    one(line2, cfg.opp ? arrowUci2 : null);
    one(line, arrowUci);
  };

  window.addEventListener('scroll', drawArrow, { passive: true, capture: true });
  window.addEventListener('resize', drawArrow);
  window.addEventListener('orientationchange', () => setTimeout(drawArrow, 250));

  // Fehlerliste
  const mistakes = () => Store.get('zp_mistakes', []);
  const renderMistakes = () => {
    const box = $('zp-mist');
    const list = mistakes().slice(-12).reverse();
    box.innerHTML = '';
    if (!list.length) { box.textContent = 'Noch keine Fehler gespeichert.'; return; }
    for (const m of list) {
      const d = document.createElement('div');
      const a = document.createElement('a');
      a.href = 'https://www.chess.com/analysis?fen=' + encodeURIComponent(m.fen);
      a.textContent = 'Üben';
      d.append(`${m.played} (besser ${m.best}) −${(m.loss / 100).toFixed(1)} · `, a);
      box.appendChild(d);
    }
    const clr = document.createElement('button');
    clr.textContent = 'Liste leeren';
    clr.style.marginTop = '6px';
    clr.onclick = () => { Store.set('zp_mistakes', []); renderMistakes(); updateToolLabels(); };
    box.appendChild(clr);
  };

  const engine = new Engine({
    loadSrc: loadEngineSource,
    factory: makeWorker,
    onStatus: () => planner && render(planner.view),
  });

  const hooks = {
    render: v => render(v),
    onMistake: m => {
      const list = mistakes();
      list.push(m);
      Store.set('zp_mistakes', list.slice(-100));
      updateToolLabels();
    },
  };
  let planner = null;
  planner = new Planner(engine, cfg, hooks);

  function updateToolLabels() {
    $('zp-t-arrow').classList.toggle('on', cfg.arrow);
    $('zp-t-hide').classList.toggle('on', cfg.hide);
    $('zp-t-opp').classList.toggle('on', cfg.opp);
    $('zp-t-friends').classList.toggle('on', friendMode);
    $('zp-t-accuracy').classList.toggle('on', cfg.accuracy < 100);
    $('zp-accuracy-range').value = cfg.accuracy;
    $('zp-accuracy-val').textContent = cfg.accuracy + '%';
    $('zp-t-pre').classList.toggle('on', cfg.premove);
    $('zp-t-depth').textContent = 'Tiefe ' + cfg.depth;
    $('zp-t-mist').textContent = 'Fehler (' + mistakes().length + ')';
    $('zp-body').hidden = cfg.collapsed;
    $('zp-min').textContent = cfg.collapsed ? '+' : '–';
  }
  $('zp-min').onclick = () => { cfg.collapsed = !cfg.collapsed; saveCfg(); updateToolLabels(); render(planner.view); };
  $('zp-t-arrow').onclick = () => { cfg.arrow = !cfg.arrow; saveCfg(); updateToolLabels(); drawArrow(); };
  $('zp-t-hide').onclick = () => { cfg.hide = !cfg.hide; saveCfg(); updateToolLabels(); render(planner.view); };
  $('zp-t-opp').onclick = () => { cfg.opp = !cfg.opp; saveCfg(); updateToolLabels(); render(planner.view); };
  $('zp-t-friends').onclick = () => {
    if (!friendMode) {
      const ok = confirm('Freunde-Modus: Nur nutzen, wenn dein Gegner Bescheid weiß und einverstanden ist.\n\n' +
        'In normalen Partien gegen andere Spieler ist Engine-Hilfe bei chess.com nicht erlaubt und kann zur Sperre deines Kontos führen.\n\n' +
        'Bleibt gespeichert, bis du ihn selbst wieder ausschaltest. Aktivieren?');
      if (!ok) return;
    }
    friendMode = !friendMode;
    cfg.friends = friendMode;
    saveCfg();
    planner.reset();
    lastSig = ''; candSig = ''; candCount = 0;
    activeMode = null;
    updateToolLabels();
    render(planner.view);
  };
  $('zp-t-accuracy').onclick = () => { const b = $('zp-accuracyBox'); b.hidden = !b.hidden; };
  $('zp-accuracy-range').oninput = () => {
    cfg.accuracy = +$('zp-accuracy-range').value;
    $('zp-accuracy-val').textContent = cfg.accuracy + '%';
    saveCfg();
    render(planner.view);
  };
  $('zp-t-pre').onclick = () => {
    cfg.premove = !cfg.premove;
    saveCfg(); updateToolLabels(); planner.reset(); lastSig = ''; candSig = ''; candCount = 0; render(planner.view);
  };
  $('zp-t-depth').onclick = () => {
    const steps = [10, 12, 14, 16, 18];
    cfg.depth = steps[(steps.indexOf(cfg.depth) + 1) % steps.length];
    cfg.movetime = cfg.depth >= 16 ? 9000 : 5000;
    saveCfg(); updateToolLabels();
  };
  $('zp-t-mist').onclick = () => { const b = $('zp-mist'); b.hidden = !b.hidden; if (!b.hidden) renderMistakes(); };

  let activeMode = null;
  const side = c => (c === 'w' ? 'Weiß' : 'Schwarz');

  function render(v) {
    const dot = $('zp-dot');
    const best = $('zp-best'), lines = $('zp-lines'), rate = $('zp-rate'), status = $('zp-status'), sub = $('zp-sub');
    best.textContent = ''; lines.textContent = ''; rate.hidden = true;
    const mateEl = $('zp-mate');
    mateEl.hidden = true;
    arrowUci = null;
    arrowUci2 = null;
    arrowUci3 = null;
    $('zp-pre').hidden = true;

    if (!activeMode || !activeMode.active) {
      dot.style.background = '#777';
      status.textContent = activeMode ? activeMode.reason : '';
      sub.textContent = 'aus';
      drawArrow();
      return;
    }
    if (engine.error) {
      dot.style.background = '#e05252';
      status.textContent = 'Engine-Fehler: ' + engine.error;
      sub.textContent = 'Fehler';
      drawArrow();
      return;
    }
    dot.style.background = v.thinking || !engine.ready ? '#f0b040' : '#4cc15b';
    status.textContent = v.status || (!engine.ready ? 'Engine lädt…' : v.over ? v.over : '') ||
      '';
    sub.textContent = activeMode.label;

    if (v.showFor && v.lines.length && v.fen) {
      const top = v.lines[0];
      const topSan = Core.sanOf(v.fen, top.pv[0]);
      sub.textContent = `${topSan} ${Core.fmtScore(top.score)}`;
      if (cfg.hide && !v.revealed) {
        const b = document.createElement('button');
        b.textContent = '👁 Zug zeigen (plane erst selbst)';
        b.onclick = () => planner.reveal();
        best.appendChild(b);
      } else {
        best.textContent = topSan;
        const sm = document.createElement('small');
        sm.textContent = `${Core.fmtScore(top.score)} · ${side(v.turn)} · T${v.depth}`;
        best.appendChild(sm);
        arrowUci = Core.accuracyPick(v.fen, v.lines, cfg.accuracy) || top.pv[0];
        if (cfg.accuracy < 100) {
          const simulated = Core.sanOf(v.fen, arrowUci);
          const a = document.createElement('div');
          a.className = 'zp-line';
          a.textContent = `Zug bei ${cfg.accuracy}% Genauigkeit: ${simulated}`;
          a.style.color = '#7edb8a';
          lines.prepend(a);
        }
        if (cfg.opp && top.pv[1]) arrowUci2 = top.pv[1]; // beste Antwort des Gegners auf deinen besten Zug
        if (top.score.mate > 0 && top.score.mate <= 2) {
          mateEl.textContent = '♚ Matt in ' + top.score.mate;
          mateEl.hidden = false;
        }
        for (const l of v.lines.slice(1)) {
          const d = document.createElement('div');
          d.className = 'zp-line';
          const b = document.createElement('b');
          b.textContent = Core.sanOf(v.fen, l.pv[0]) + ' ' + Core.fmtScore(l.score);
          d.append(b, Core.formatPv(v.fen, l.pv.slice(1), 4));
          lines.appendChild(d);
        }
        const d = document.createElement('div');
        d.className = 'zp-line';
        d.textContent = Core.formatPv(v.fen, top.pv, 6);
        lines.prepend(d);

      }
    } else if (v.fen && !v.over) {
      best.textContent = v.turn === v.me || activeMode.kind === 'analysis' || activeMode.kind === 'finished' ? '…' : 'Gegner am Zug';
      if (cfg.opp && v.turn !== v.me && v.lines.length) arrowUci2 = v.lines[0].pv[0]; // bester Zug des Gegners jetzt
      if (v.stmScore && v.turn !== v.me) {
        const mine = Core.fmtScore(Core.negate(v.stmScore));
        const d = document.createElement('div');
        d.className = 'zp-line';
        d.textContent = `Stellung für dich: ${mine}`;
        lines.appendChild(d);
      }
    }

    if (v.premove && cfg.premove && (activeMode.kind === 'bot' || activeMode.kind === 'friends')) {
      const pre = $('zp-pre');
      pre.textContent = `⚡ Premove möglich: ${v.premove.san} (sicher)`;
      pre.hidden = false;
      arrowUci3 = v.premove.uci;
    }

    if (v.rating) {
      rate.hidden = false;
      const r = v.rating;
      if (r.unrated) { rate.style.borderLeftColor = '#888'; rate.textContent = r.unrated; }
      else {
        rate.style.borderLeftColor = r.cls.color;
        rate.textContent = '';
        const t = document.createElement('b');
        t.textContent = `${side(r.mover)}: ${r.san} – ${r.cls.label}`;
        t.style.color = r.cls.color;
        rate.appendChild(t);
        if (!r.isBest) {
          const d = document.createElement('div');
          d.textContent = `Verlust −${(r.loss / 100).toFixed(1)} · besser: ${r.bestSan} (${r.bestEval})`;
          rate.appendChild(d);
        }
      }
    }
    drawArrow();
  }

  // Hauptschleife: Brett beobachten, erst bei stabiler Stellung auswerten
  let pathSeen = location.pathname;
  let candSig = '', candCount = 0, lastSig = '';
  let engineStarted = false;

  setInterval(() => {
    if (location.pathname !== pathSeen) {
      pathSeen = location.pathname;
      planner.reset();
      lastSig = ''; candSig = ''; candCount = 0;
    }
    const mode = pageMode();
    const changed = !activeMode || activeMode.active !== mode.active || activeMode.kind !== mode.kind;
    activeMode = mode;
    if (changed) {
      if (!mode.active) { planner.reset(); lastSig = ''; }
      render(planner.view);
    }
    if (!mode.active) return;

    if (!engineStarted) { engineStarted = true; engine.start(); }
    const board = Board.find();
    if (!board) { drawArrow(); return; }
    drawArrow();
    const pieces = Board.readPieces(board);
    if (!Board.valid(pieces)) return;
    const flipped = Board.isFlipped(board);
    const sig = Core.placementFromPieces(pieces) + '|' + flipped + '|' + mode.kind;
    if (sig === lastSig) return;
    if (sig !== candSig) { candSig = sig; candCount = 1; return; }
    if (++candCount < 2) return;
    lastSig = sig;
    planner.onBoard({ pieces, highlights: Board.readHighlights(board), flipped, kind: mode.kind });
  }, 300);

  updateToolLabels();
  render(planner.view);
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' &&
    /(^|\.)chess\.com$/i.test(location.hostname) && !window.__zpBooted) {
  window.__zpBooted = true;
  const start = () => { try { bootUI(); } catch (e) { console.error('[Zug-Planer]', e); } };
  if (document.body) start(); else window.addEventListener('DOMContentLoaded', start);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Core, Engine, Planner, Board };
}