// Schnelle Logiktests ohne Browser/Engine: Core, Seitenmodus-Schutz, UCI-Parser.
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const res = path.join(__dirname, '..', 'ChessPlannerIOS', 'Resources');

const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(res, 'Engine', 'chess.js'), 'utf8'), ctx);
ctx.module = { exports: {} };
// Ohne document/window bootet die UI nicht; es werden nur Core/Engine/Planner/Board exportiert.
vm.runInContext(fs.readFileSync(path.join(res, 'planner.user.js'), 'utf8'), ctx);
const { Core } = ctx.module.exports;

let fails = 0;
const eq = (name, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); if (!ok) { fails++; console.log('FAIL', name, JSON.stringify(a), '!=', JSON.stringify(b)); } else console.log('ok  ', name); };

// Startstellung -> FEN
const startPieces = [];
const back = 'rnbqkbnr';
for (let f = 1; f <= 8; f++) {
  startPieces.push({ color: 'w', type: back[f - 1], file: f, rank: 1 }, { color: 'w', type: 'p', file: f, rank: 2 },
                   { color: 'b', type: 'p', file: f, rank: 7 }, { color: 'b', type: back[f - 1], file: f, rank: 8 });
}
eq('placement', Core.placementFromPieces(startPieces), 'RNBQKBNR/PPPPPPPP/8/8/8/8/pppppppp/rnbqkbnr'.split('/').reverse().join('/'));
const g = Core.initGame(startPieces, []);
eq('initGame legal', !!g && g.moves().length, 20);
eq('findMoveSeq e4', (() => { const g2 = Core.initGame(startPieces, []); const g3 = new ctx.Chess(); g3.move('e4'); const s = Core.findMoveSeq(g2, Core.placementOf(g3.fen())); return s && Core.uciOf(s[0]); })(), 'e2e4');
eq('parseInfo', Core.parseInfo('info depth 10 seldepth 12 multipv 2 score cp 34 nodes 1 pv e2e4 e7e5').score, { cp: 34 });
eq('parseInfo bound ignored', Core.parseInfo('info depth 10 multipv 1 score cp 34 lowerbound pv e2e4'), null);
eq('classify', Core.classify(120, false).key, 'mistake');
const lines = [{ score: { cp: 100 }, pv: ['e2e4'] }, { score: { cp: 20 }, pv: ['d2d4'] }, { score: { cp: -300 }, pv: ['a2a3'] }];
eq('accuracy 100 = best', Core.accuracyPick('x', lines, 100), 'e2e4');
eq('accuracy 0 deterministic', Core.accuracyPick('x', lines, 0) === Core.accuracyPick('x', lines, 0), true);
eq('premoveStillLegal', Core.premoveStillLegal('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1', 'a2a3'), true); // Gegner (Schwarz) am Zug, Premove ist ein Weißzug

if (fails) { console.log(fails + ' Test(s) fehlgeschlagen'); process.exit(1); }
console.log('Alle Tests bestanden');
