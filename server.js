// Máy chủ game dân gian - chỉ cần Node.js 18+, không cần cài thư viện.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const W = 1000, H = 600, R = 18, TICK = 50;

const GAMES = {
  keoco:  { name: 'Kéo co',             min: 2, max: 20, teams: true },
  cuopco: { name: 'Cướp cờ',            min: 2, max: 16, teams: true },
  meo:    { name: 'Mèo đuổi chuột',     min: 2, max: 16 },
  bitmat: { name: 'Bịt mắt bắt dê',     min: 2, max: 12 },
  oaq:    { name: 'Ô ăn quan',          min: 2, max: 2 },
  ott:    { name: 'Oẳn tù tì',          min: 2, max: 30 },
};

const players = new Map(); // id -> player
const rooms = new Map();   // code -> room

const rid = n => crypto.randomBytes(n).toString('hex');
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function send(p, type, data) {
  if (p && p.res) p.res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
}
const members = room => room.ids.map(id => players.get(id)).filter(Boolean);
const broadcast = (room, type, data) => members(room).forEach(p => send(p, type, data));

function lobbyList() {
  return [...rooms.values()].filter(r => !r.private).map(r => ({
    code: r.code, name: r.name, game: r.game, count: r.ids.length,
    max: GAMES[r.game].max, playing: !!r.state && !r.state.over,
  }));
}
function pushLobby() {
  const list = lobbyList();
  for (const p of players.values()) if (!p.room) send(p, 'lobby', { rooms: list, online: players.size });
}
function pushRoom(room) {
  broadcast(room, 'room', {
    code: room.code, name: room.name, game: room.game, host: room.host, private: room.private,
    min: GAMES[room.game].min, max: GAMES[room.game].max, teams: !!GAMES[room.game].teams,
    playing: !!room.state && !room.state.over,
    players: members(room).map(p => ({ id: p.id, name: p.name, team: p.team, wins: p.wins, seat: seated(room, p.id) })),
  });
}
// Ai được chơi ván tới: những người vào phòng sớm nhất; còn lại xem.
const seated = (room, id) => room.ids.indexOf(id) < GAMES[room.game].max;

function balanceTeam(room) {
  const c = [0, 0];
  members(room).forEach(p => { if (p.team != null) c[p.team]++; });
  return c[0] <= c[1] ? 0 : 1;
}
function join(p, room) {
  leave(p);
  p.team = balanceTeam(room);
  p.wins = 0;
  p.room = room.code;
  room.ids.push(p.id);
  send(p, 'chatlog', { log: room.chat });
  pushRoom(room);
  if (room.state) sendState(room, p);
  pushLobby();
}
function leave(p) {
  const room = rooms.get(p.room);
  p.room = null;
  if (!room) return;
  room.ids = room.ids.filter(i => i !== p.id);
  if (!room.ids.length) { rooms.delete(room.code); return pushLobby(); }
  if (room.host === p.id) room.host = room.ids[0];
  if (room.state && !room.state.over) ENGINE[room.game].drop(room, p.id);
  pushRoom(room);
  pushLobby();
}

function finish(room, text, winners = []) {
  const s = room.state;
  if (!s || s.over) return;
  s.over = true;
  s.result = text;
  winners.forEach(id => { const p = players.get(id); if (p && p.room === room.code) p.wins++; });
  members(room).forEach(p => sendState(room, p));
  pushRoom(room);
  pushLobby();
}
function sendState(room, p) {
  const s = room.state;
  const view = ENGINE[room.game].view(room, s, p.id);
  send(p, 'state', { game: room.game, over: s.over, result: s.result, left: s.end ? Math.max(0, Math.ceil((s.end - Date.now()) / 1000)) : null, ...view });
}

// ---------- Di chuyển chung cho các trò chạy nhảy ----------
function move(a, speed) {
  const p = players.get(a.id);
  if (!p || a.out || a.frozen > Date.now()) return;
  let { x, y } = p.input;
  const len = Math.hypot(x, y);
  if (len > 1) { x /= len; y /= len; }
  a.x = clamp(a.x + x * speed * TICK / 1000, R, W - R);
  a.y = clamp(a.y + y * speed * TICK / 1000, R, H - R);
}
const actorView = a => ({ id: a.id, name: a.name, x: Math.round(a.x), y: Math.round(a.y), team: a.team, role: a.role, out: a.out, frozen: a.frozen > Date.now() });
const actor = (p, x, y, extra) => ({ id: p.id, name: p.name, x, y, out: false, frozen: 0, ...extra });

// ---------- Kéo co ----------
const keoco = {
  start(room, ps) {
    return { pos: 0, members: ps.map(p => ({ id: p.id, name: p.name, team: p.team, last: null, at: 0, pulls: 0 })), end: Date.now() + 34000, go: Date.now() + 4000 };
  },
  action(room, s, p, m) {
    const me = s.members.find(a => a.id === p.id);
    const now = Date.now();
    // Phải bấm luân phiên trái/phải, tối đa khoảng 14 nhịp mỗi giây.
    if (!me || now < s.go || !['L', 'R'].includes(m.side) || me.last === m.side || now - me.at < 70) return;
    me.last = m.side; me.at = now; me.pulls++;
    const size = s.members.filter(a => a.team === me.team).length;
    s.pos += (me.team === 0 ? -1 : 1) * 2.2 / size; // chia theo sĩ số nên đội ít người không thiệt
  },
  tick(room, s) {
    if (Math.abs(s.pos) >= 100 || Date.now() >= s.end) {
      const win = s.pos < 0 ? 0 : s.pos > 0 ? 1 : null;
      finish(room, win == null ? 'Hòa!' : `Đội ${win ? 'Xanh' : 'Đỏ'} thắng!`, s.members.filter(a => a.team === win).map(a => a.id));
    }
  },
  drop(room, id) {
    const s = room.state;
    s.members = s.members.filter(a => a.id !== id);
    for (const t of [0, 1]) if (!s.members.some(a => a.team === t)) return finish(room, `Đội ${t ? 'Đỏ' : 'Xanh'} thắng (đối phương bỏ cuộc)`, s.members.map(a => a.id));
  },
  view: (room, s) => ({ pos: s.pos, wait: Math.max(0, Math.ceil((s.go - Date.now()) / 1000)), members: s.members.map(a => ({ id: a.id, name: a.name, team: a.team, pulls: a.pulls })) }),
};

// ---------- Cướp cờ ----------
const BASE = [{ x: 60, y: 300 }, { x: 940, y: 300 }];
const spawn = (team, i) => ({ x: team ? 930 : 70, y: 100 + (i * 83) % 420 });
const cuopco = {
  start(room, ps) {
    const n = [0, 0];
    const actors = ps.map(p => { const i = n[p.team]++; return actor(p, spawn(p.team, i).x, spawn(p.team, i).y, { team: p.team, slot: i }); });
    return { actors, flag: { x: 500, y: 300, by: null }, score: [0, 0], end: Date.now() + 120000 };
  },
  action() {},
  tick(room, s) {
    const now = Date.now(), f = s.flag;
    for (const a of s.actors) move(a, f.by === a.id ? 180 : 215);
    let c = s.actors.find(a => a.id === f.by);
    if (!c) {
      const near = shuffle(s.actors.filter(a => a.frozen <= now && dist(a, f) < R + 14));
      if (near.length) { c = near[0]; f.by = c.id; }
    }
    if (c) {
      f.x = c.x; f.y = c.y;
      const tagger = s.actors.find(a => a.team !== c.team && a.frozen <= now && dist(a, c) < R * 2);
      if (tagger) {
        Object.assign(c, spawn(c.team, c.slot), { frozen: now + 2000 });
        Object.assign(f, { x: 500, y: 300, by: null });
      } else if (dist(c, BASE[c.team]) < 70) {
        s.score[c.team]++;
        Object.assign(f, { x: 500, y: 300, by: null });
        s.actors.forEach(a => Object.assign(a, spawn(a.team, a.slot), { frozen: now + 1500 }));
      }
    }
    if (s.score.some(v => v >= 3) || now >= s.end) {
      const [r, b] = s.score, win = r > b ? 0 : b > r ? 1 : null;
      finish(room, win == null ? `Hòa ${r} - ${b}` : `Đội ${win ? 'Xanh' : 'Đỏ'} thắng ${r} - ${b}`, s.actors.filter(a => a.team === win).map(a => a.id));
    }
  },
  drop(room, id) {
    const s = room.state;
    if (s.flag.by === id) Object.assign(s.flag, { x: 500, y: 300, by: null });
    s.actors = s.actors.filter(a => a.id !== id);
    for (const t of [0, 1]) if (!s.actors.some(a => a.team === t)) return finish(room, `Đội ${t ? 'Đỏ' : 'Xanh'} thắng (đối phương bỏ cuộc)`, s.actors.map(a => a.id));
  },
  view: (room, s) => ({ actors: s.actors.map(actorView), flag: s.flag, score: s.score }),
};

// ---------- Mèo đuổi chuột ----------
const BUSHES = [{ x: 300, y: 180, r: 55 }, { x: 700, y: 180, r: 55 }, { x: 500, y: 320, r: 65 }, { x: 300, y: 450, r: 55 }, { x: 700, y: 450, r: 55 }];
function pushOut(a) {
  for (const b of BUSHES) {
    const d = dist(a, b), min = b.r + R;
    if (d < min) { const k = min / (d || 1); a.x = b.x + (a.x - b.x || 1) * k; a.y = b.y + (a.y - b.y) * k; }
  }
}
const meo = {
  start(room, ps) {
    const order = shuffle([...ps]), cats = Math.max(1, Math.floor(ps.length / 4));
    const actors = order.map((p, i) => i < cats
      ? actor(p, 60, 80 + i * 130, { role: 'meo', frozen: Date.now() + 3000 })
      : actor(p, 940, 50 + ((i - cats) * 97) % 500, { role: 'chuot' }));
    return { actors, end: Date.now() + 63000 };
  },
  action() {},
  tick(room, s) {
    const now = Date.now();
    for (const a of s.actors) { move(a, a.role === 'meo' ? 220 : 200); pushOut(a); }
    for (const c of s.actors.filter(a => a.role === 'meo' && a.frozen <= now))
      for (const m of s.actors) if (m.role === 'chuot' && !m.out && dist(c, m) < R * 2) m.out = true;
    this.check(room, s);
  },
  check(room, s) {
    const cats = s.actors.filter(a => a.role === 'meo'), mice = s.actors.filter(a => a.role === 'chuot');
    const alive = mice.filter(a => !a.out);
    if (!cats.length) finish(room, 'Mèo bỏ cuộc, chuột thắng!', mice.map(a => a.id));
    else if (!mice.length) finish(room, 'Chuột bỏ cuộc, mèo thắng!', cats.map(a => a.id));
    else if (!alive.length) finish(room, 'Mèo đã bắt hết chuột!', cats.map(a => a.id));
    else if (Date.now() >= s.end) finish(room, `Chuột thắng! Còn ${alive.length} chú thoát được`, alive.map(a => a.id));
  },
  drop(room, id) { const s = room.state; s.actors = s.actors.filter(a => a.id !== id); this.check(room, s); },
  view: (room, s) => ({ actors: s.actors.map(actorView), bushes: BUSHES }),
};

// ---------- Bịt mắt bắt dê ----------
const SIGHT = 110;
const bitmat = {
  start(room, ps) {
    const order = shuffle([...ps]);
    const actors = order.map((p, i) => i === 0
      ? actor(p, 500, 300, { role: 'bat', frozen: Date.now() + 3000 })
      : actor(p, i % 2 ? 80 : 920, 60 + (i * 89) % 480, { role: 'de' }));
    return { actors, calls: [], next: Date.now() + 3000, end: Date.now() + 63000 };
  },
  action() {},
  tick(room, s) {
    const now = Date.now();
    for (const a of s.actors) move(a, a.role === 'bat' ? 225 : 150);
    const bat = s.actors.find(a => a.role === 'bat');
    if (bat && bat.frozen <= now) for (const g of s.actors) if (g.role === 'de' && !g.out && dist(bat, g) < R * 2) g.out = true;
    if (now >= s.next) { // dê kêu "be be", người bịt mắt thấy vị trí trong chốc lát
      s.calls = s.actors.filter(a => a.role === 'de' && !a.out).map(a => ({ x: Math.round(a.x), y: Math.round(a.y), t: now }));
      s.next = now + 2500;
    }
    this.check(room, s);
  },
  check(room, s) {
    const bat = s.actors.find(a => a.role === 'bat'), goats = s.actors.filter(a => a.role === 'de'), alive = goats.filter(a => !a.out);
    if (!bat) finish(room, 'Người bắt bỏ cuộc, dê thắng!', goats.map(a => a.id));
    else if (!goats.length) finish(room, 'Dê bỏ cuộc, người bắt thắng!', [bat.id]);
    else if (!alive.length) finish(room, `${bat.name} đã bắt hết dê!`, [bat.id]);
    else if (Date.now() >= s.end) finish(room, `Dê thắng! Còn ${alive.length} con`, alive.map(a => a.id));
  },
  drop(room, id) { const s = room.state; s.actors = s.actors.filter(a => a.id !== id); this.check(room, s); },
  view(room, s, id) {
    const me = s.actors.find(a => a.id === id);
    const blind = !s.over && me && me.role === 'bat';
    // Máy chủ không gửi vị trí dê ở ngoài tầm cho người bịt mắt (chống gian lận).
    return {
      blind: blind ? SIGHT : 0,
      actors: s.actors.filter(a => !blind || a.id === id || dist(a, me) < SIGHT).map(actorView),
      calls: s.calls.filter(c => Date.now() - c.t < 900),
    };
  },
};

// ---------- Ô ăn quan ----------
// Ô 0-4: người thứ nhất, ô 6-10: người thứ hai, ô 5 và 11: ô quan.
const isQuan = i => i === 5 || i === 11;
const own = side => side ? [6, 7, 8, 9, 10] : [0, 1, 2, 3, 4];
const oaq = {
  start(room, ps) {
    const s = { board: Array.from({ length: 12 }, (_, i) => isQuan(i) ? 0 : 5), quan: { 5: true, 11: true }, score: [0, 0], turn: 0, seats: ps.map(p => ({ id: p.id, name: p.name })), log: 'Bắt đầu ván mới', deadline: Date.now() + 45000, path: [] };
    return s;
  },
  empty: (s, i) => s.board[i] === 0 && !s.quan[i],
  action(room, s, p, m) {
    if (s.seats[s.turn]?.id !== p.id) return;
    const cell = Number(m.cell), dir = m.dir === 1 ? 1 : -1;
    if (!own(s.turn).includes(cell) || !s.board[cell]) return;
    this.play(room, s, cell, dir);
  },
  play(room, s, cell, dir) {
    const next = i => (i + dir + 12) % 12;
    let i = cell, hand = s.board[cell], gained = 0, guard = 0;
    s.board[cell] = 0;
    s.path = [cell];
    while (guard++ < 200) {
      while (hand > 0) { i = next(i); s.board[i]++; hand--; s.path.push(i); }
      const n = next(i);
      if (!this.empty(s, n)) {
        if (isQuan(n)) break;
        hand = s.board[n]; s.board[n] = 0; i = n; continue;
      }
      let e = n;
      while (this.empty(s, e) && !this.empty(s, next(e))) {
        const t = next(e);
        gained += s.board[t] + (s.quan[t] ? 10 : 0);
        s.board[t] = 0; if (isQuan(t)) s.quan[t] = false;
        e = next(t);
      }
      break;
    }
    s.score[s.turn] += gained;
    s.log = `${s.seats[s.turn].name} đi ô ${own(s.turn).indexOf(cell) + 1}, ăn ${gained} điểm`;
    if (this.empty(s, 5) && this.empty(s, 11)) return this.end(room, s);
    s.turn = 1 - s.turn;
    const side = own(s.turn);
    if (side.every(c => !s.board[c])) { // hết quân: rải lại 5 dân (được phép nợ)
      side.forEach(c => s.board[c] = 1);
      s.score[s.turn] -= 5;
      s.log += ` · ${s.seats[s.turn].name} rải lại quân`;
    }
    s.deadline = Date.now() + 45000;
  },
  end(room, s) {
    for (const side of [0, 1]) for (const c of own(side)) { s.score[side] += s.board[c]; s.board[c] = 0; }
    const [a, b] = s.score;
    finish(room, a === b ? `Hòa ${a} - ${b}` : `${s.seats[a > b ? 0 : 1].name} thắng ${Math.max(a, b)} - ${Math.min(a, b)}`, a === b ? [] : [s.seats[a > b ? 0 : 1].id]);
  },
  tick(room, s) {
    if (Date.now() < s.deadline) return;
    const cells = own(s.turn).filter(c => s.board[c]);
    this.play(room, s, cells[crypto.randomInt(cells.length)], crypto.randomInt(2) ? 1 : -1);
    if (!s.over) members(room).forEach(p => sendState(room, p));
  },
  drop(room, id) {
    const s = room.state, k = s.seats.findIndex(x => x.id === id);
    if (k >= 0) finish(room, `${s.seats[1 - k].name} thắng (đối thủ rời phòng)`, [s.seats[1 - k].id]);
  },
  view: (room, s) => ({ board: s.board, quan: s.quan, score: s.score, turn: s.turn, seats: s.seats, log: s.log, secs: Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000)) }),
};

// ---------- Oẳn tù tì ----------
const BEATS = { keo: 'bao', bua: 'keo', bao: 'bua' };
const ott = {
  start(room, ps) {
    return { alive: ps.map(p => p.id), names: Object.fromEntries(ps.map(p => [p.id, p.name])), picks: {}, round: 1, idle: 0, deadline: Date.now() + 10000, last: null };
  },
  action(room, s, p, m) {
    if (!s.alive.includes(p.id) || !Object.hasOwn(BEATS, m.pick)) return;
    s.picks[p.id] = m.pick;
    if (s.alive.every(id => s.picks[id])) this.resolve(room, s);
  },
  resolve(room, s) {
    const chosen = s.alive.filter(id => s.picks[id]);
    s.last = s.alive.map(id => ({ name: s.names[id], pick: s.picks[id] || null }));
    if (!chosen.length) {
      if (++s.idle >= 3) return finish(room, 'Không ai ra tay, ván đấu hủy');
    } else {
      s.idle = 0;
      const kinds = [...new Set(chosen.map(id => s.picks[id]))];
      let keep = chosen;
      if (kinds.length === 2) {
        const win = BEATS[kinds[0]] === kinds[1] ? kinds[0] : kinds[1];
        keep = chosen.filter(id => s.picks[id] === win);
      }
      s.alive = keep;
    }
    s.picks = {}; s.round++; s.deadline = Date.now() + 10000;
    if (s.alive.length === 1) finish(room, `${s.names[s.alive[0]]} là người thắng cuộc!`, s.alive);
  },
  tick(room, s) {
    if (Date.now() < s.deadline) return;
    this.resolve(room, s);
    if (!s.over) members(room).forEach(p => sendState(room, p));
  },
  drop(room, id) {
    const s = room.state;
    s.alive = s.alive.filter(x => x !== id);
    delete s.picks[id];
    if (s.alive.length === 1) finish(room, `${s.names[s.alive[0]]} là người thắng cuộc!`, s.alive);
    else if (!s.alive.length) finish(room, 'Ván đấu hủy');
  },
  view: (room, s, id) => ({ alive: s.alive, round: s.round, mine: s.picks[id] || null, ready: Object.keys(s.picks).length, last: s.last, secs: Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000)) }),
};

const ENGINE = { keoco, cuopco, meo, bitmat, oaq, ott };
const REALTIME = new Set(['keoco', 'cuopco', 'meo', 'bitmat']);

let beat = 0;
setInterval(() => {
  beat++;
  for (const room of rooms.values()) {
    const s = room.state;
    if (!s || s.over) continue;
    ENGINE[room.game].tick(room, s);
    if (!s.over && (REALTIME.has(room.game) || beat % 10 === 0)) members(room).forEach(p => sendState(room, p));
  }
  if (beat % 300 === 0) for (const p of players.values()) p.res && p.res.write(': ping\n\n');
}, TICK);

// ---------- Lệnh từ người chơi ----------
function handle(p, m) {
  const room = rooms.get(p.room);
  switch (m.type) {
    case 'create': {
      if (!Object.hasOwn(GAMES, m.game)) return;
      if (rooms.size >= 500) return send(p, 'error', { msg: 'Máy chủ đã đầy phòng' });
      let code; do code = rid(3).slice(0, 5).toUpperCase(); while (rooms.has(code));
      const r = { code, name: clean(m.name, 30) || `Phòng của ${p.name}`, game: m.game, private: !!m.private, host: p.id, ids: [], chat: [], state: null };
      rooms.set(code, r);
      return join(p, r);
    }
    case 'join': {
      const r = rooms.get(clean(m.code, 8).toUpperCase());
      if (!r) return send(p, 'error', { msg: 'Không tìm thấy phòng' });
      if (r.ids.length >= 40) return send(p, 'error', { msg: 'Phòng đã đầy' });
      return r.code === p.room ? undefined : join(p, r);
    }
    case 'quick': { // ghép vào phòng công khai còn chỗ, không có thì tạo mới
      const r = [...rooms.values()].find(r => !r.private && r.game === m.game && r.ids.length < GAMES[r.game].max && (!r.state || r.state.over));
      return r ? join(p, r) : handle(p, { type: 'create', game: m.game });
    }
    case 'leave': leave(p); return send(p, 'left', {}), pushLobby();
    case 'input':
      p.input = { x: clamp(Number(m.x) || 0, -1, 1), y: clamp(Number(m.y) || 0, -1, 1) };
      return;
  }
  if (!room) return;
  const playing = room.state && !room.state.over;
  switch (m.type) {
    case 'chat': {
      const text = clean(m.text, 200);
      if (!text || Date.now() - p.chatAt < 400) return;
      p.chatAt = Date.now();
      room.chat.push({ name: p.name, text });
      room.chat = room.chat.slice(-30);
      return broadcast(room, 'chat', { name: p.name, text });
    }
    case 'team':
      if (!playing) { p.team = p.team ? 0 : 1; pushRoom(room); }
      return;
    case 'setgame':
      if (room.host === p.id && !playing && Object.hasOwn(GAMES, m.game)) { room.game = m.game; room.state = null; pushRoom(room); pushLobby(); }
      return;
    case 'start': {
      if (room.host !== p.id || playing) return;
      const g = GAMES[room.game];
      const ps = members(room).slice(0, g.max);
      if (ps.length < g.min) return send(p, 'error', { msg: `Cần ít nhất ${g.min} người` });
      if (g.teams && new Set(ps.map(x => x.team)).size < 2) return send(p, 'error', { msg: 'Mỗi đội cần ít nhất 1 người' });
      ps.forEach(x => x.input = { x: 0, y: 0 });
      room.state = { ...ENGINE[room.game].start(room, ps), over: false, result: '' };
      members(room).forEach(x => sendState(room, x));
      pushRoom(room);
      return pushLobby();
    }
    case 'act':
      if (playing) {
        ENGINE[room.game].action(room, room.state, p, m);
        if (!room.state.over && !REALTIME.has(room.game)) members(room).forEach(x => sendState(room, x));
      }
  }
}

// ---------- HTTP + Server-Sent Events ----------
const INDEX = path.join(__dirname, 'public', 'index.html');
function body(req, cb) {
  let d = '';
  req.on('data', c => { d += c; if (d.length > 2000) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(d) || {}); } catch { cb(null); } });
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(INDEX).pipe(res);
  }
  if (req.method === 'POST' && url.pathname === '/hello') return body(req, m => {
    const name = clean(m && m.name, 16);
    if (!name) return json(res, 400, { error: 'Nhập tên' });
    if (players.size >= 2000) return json(res, 503, { error: 'Máy chủ đầy' });
    const p = { id: rid(6), token: rid(16), name, room: null, team: 0, wins: 0, input: { x: 0, y: 0 }, res: null, chatAt: 0 };
    players.set(p.id, p);
    p.timer = setTimeout(() => remove(p), 15000);
    json(res, 200, { id: p.id, token: p.token });
  });
  const auth = (id, token) => { const p = players.get(id); return p && p.token === token ? p : null; };
  if (req.method === 'GET' && url.pathname === '/events') {
    const p = auth(url.searchParams.get('id'), url.searchParams.get('token'));
    if (!p) { res.writeHead(403); return res.end(); }
    clearTimeout(p.timer);
    if (p.res) p.res.end();
    p.res = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const room = rooms.get(p.room);
    if (room) { send(p, 'chatlog', { log: room.chat }); pushRoom(room); if (room.state) sendState(room, p); }
    else { send(p, 'left', {}); pushLobby(); }
    req.on('close', () => {
      if (p.res !== res) return;
      p.res = null; p.input = { x: 0, y: 0 };
      p.timer = setTimeout(() => remove(p), 15000); // chờ 15 giây để kết nối lại
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/send') return body(req, m => {
    const p = m && auth(m.id, m.token);
    if (!p) return json(res, 403, { error: 'Phiên hết hạn' });
    handle(p, m);
    json(res, 200, { ok: true });
  });
  res.writeHead(404); res.end('Not found');
}).listen(PORT, () => console.log(`Mở http://localhost:${PORT}`));

function remove(p) { leave(p); players.delete(p.id); pushLobby(); }
