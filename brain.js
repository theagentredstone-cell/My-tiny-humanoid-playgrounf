// The robot's body brain: reflexes, habits, wants and building-block moves.
//
// It runs 50 times a second, forever, whether or not anyone is talking to it.
// It only ever sees `senses` (what a real robot can feel) and only ever outputs servo angles,
// so the same code can drive the simulator and, later, the real robot.
//
// Three speeds, like an animal:
//   reflexes  - instant: being lifted, falling, getting poked
//   habits    - quick: look at things that move, notice new things, follow you with its eyes
//   wants     - slow: boredom, loneliness, tiredness decide what it does on its own
//
// A thinking brain (thinker.js, an AI model) can sit on top: it hears what the body hears and
// feels, and answers with things to say and do. The body keeps running while it thinks, and
// reflexes always win.

export const HZ = 50;
const DT = 1 / HZ;

export const SERVOS = ['hip_l', 'hip_r', 'ankle_l', 'ankle_r', 'sh_pitch_l', 'sh_roll_l',
  'sh_pitch_r', 'sh_roll_r', 'neck_pan', 'neck_tilt'];
export const REST = { hip_l: 0, hip_r: 0, ankle_l: 0, ankle_r: 0, sh_pitch_l: 0, sh_roll_l: 0.12,
  sh_pitch_r: 0, sh_roll_r: 0.12, neck_pan: 0, neck_tilt: 0 };

// ---- walking (keep in sync with sim/gait.py) ----------------------------------------------
const MAX_TURN = 0.15;
const SPIN_LEFT = { hip_l: 0.6, hip_r: -0.6, ankle: 1.0, period: 1.0 };
const SPIN_RIGHT = { hip_l: -0.6, hip_r: 0.6, ankle: 0.7, period: 0.8 };
// steering (keep in sync with sim/tune_robust.py)
const STEER = { maxTurn: 0.06, gain: 0.3, spinEnter: 0.8, spinExit: 0.3, fade: 1.0 };
// claw: where to stop and look, how well lined up, where the jaws hold things, how fast it creeps
// (squeezing shut on nothing reads -0.40; a thin key blade still reads about -0.33)
const CLAW = { stopAt: 0.17, aim: 0.18, reach: 0.095, empty: -0.36, shut: -0.385, gentle: 0.4, carry: 0.6, open: {},
  // measured: metres moved forward for seconds of walking (it speeds up over the first second)
  creep: [[0, 0], [0.015, 1], [0.031, 2], [0.047, 3], [0.063, 4], [0.079, 5], [0.095, 6], [0.128, 8]] };

const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const lerp = (a, b, s) => a + (b - a) * s;
const wrap = (a) => ((a + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

export class Gait {
  constructor(dials) { this.d = { ...dials, turn: 0 }; this.phase = 0; this.mode = 0; this.betweenSteps = false; }

  step(dt, ramp = 1, direction = 1, spin = 0) {
    const d = this.d;
    const want = Math.sign(spin);
    let m = this.mode > 0 ? SPIN_LEFT : SPIN_RIGHT;
    let a = this.mode ? 1 : 0;
    const period = d.period * lerp(1, m.period, a);
    const before = this.phase;
    this.phase = (this.phase + 2 * Math.PI * dt / period) % (2 * Math.PI);
    const crossed = this.phase < before || (before < Math.PI && this.phase >= Math.PI);
    this.betweenSteps = crossed;
    if (want !== this.mode && (crossed || ramp < 0.05)) {
      this.mode = want;
      m = this.mode > 0 ? SPIN_LEFT : SPIN_RIGHT;
      a = this.mode ? 1 : 0;
    }
    const turn = clamp(d.turn, -MAX_TURN, MAX_TURN) * (1 - a);
    const hl = lerp(1 + turn, m.hip_l, a), hr = lerp(1 - turn, m.hip_r, a), ank = lerp(1, m.ankle, a);
    const swing = ramp * d.hip_amp * Math.sin(this.phase) * (a > 0 ? 1 : direction);
    return {
      hip_l: swing * hl, hip_r: swing * hr,
      ankle_l: ramp * (d.ankle_offset + d.ankle_amp * ank * Math.sin(this.phase + d.ankle_phase_l)),
      ankle_r: ramp * (-d.ankle_offset + d.ankle_amp * ank * Math.sin(this.phase + d.ankle_phase_r)),
    };
  }
}

// Words it understands for now. The AI model (next step) replaces this list.
const NAMES = { ball: 'ball', cup: 'cup', block: 'block', cube: 'block', box: 'block', keys: 'keys', key: 'keys' };

export class Brain {
  constructor(dials) { this.dials = dials; this.reset(); }

  reset() {
    this.t = 0;
    this.targets = { ...REST };
    this.pose = { ...REST };            // where tasks want the arms and head
    this.gait = new Gait(this.dials);
    this.loco = { active: false, spin: 0, direction: 1, turn: 0, ramp: 0, speed: 1 };
    this.feel = { energy: 1, bored: 0.35, lonely: 0.2, startled: 0 };
    this.state = 'ok';                  // reflex state: ok | lifted | falling | fallen
    this.stateSince = 0;
    this.task = null;
    this.doing = 'Standing around';
    this.headBusy = false;
    this.attention = null;              // what the eyes are following
    this.memory = {};                   // name -> { seen, visited, bearing, dist }
    this.bubble = { say: '', sayUntil: 0, think: '', thinkUntil: 0 };
    this.log = [];
    this.cool = {};
    this.lift = 0; this.ground = 0; this.lowTime = 0; this.brace = 0;
    this.lastLegs = -1e9; this.lastArms = -1e9; this.prevTargets = { ...REST };
    this.prevAcc = null;
    this.events = [];                   // what happened, for the thinking brain to read
    this.quiet = false;                 // true when the thinking brain does the talking
    this.mindBusy = false;              // true while the thinking brain is deciding or has a plan
    this.onWant = null;                 // (want) => true if the thinking brain will handle it
    this.guard = false;                 // guard mode: stay put and watch the room
    // (this.vocab: names of things its vision can recognise, set by whoever builds the room)
    this.clawTarget = 0;                // claw add-on: 0 = jaws parallel, 1 = wide open, -0.4 = squeeze
    this.holding = null;                // what the claw is holding
  }

  get hasClaw() { return this.s?.claw !== undefined; }

  note(kind, text, extra = {}) {
    this.events.push({ t: this.t, kind, text, ...extra });
    if (this.events.length > 60) this.events.splice(0, this.events.length - 60);
  }

  // ---- talking and thinking -----------------------------------------------------------------
  say(text) {
    this.note('said', text);
    this.bubble.say = text; this.bubble.sayUntil = this.t + 2.5 + text.length * 0.05;
    this.log.unshift({ t: this.t, kind: 'say', text }); this.log.length = Math.min(this.log.length, 30);
  }
  think(text) {
    this.bubble.think = text; this.bubble.thinkUntil = this.t + 3 + text.length * 0.04;
    this.log.unshift({ t: this.t, kind: 'think', text }); this.log.length = Math.min(this.log.length, 30);
  }
  // Small talk that tasks make on their own. Silent when the thinking brain does the talking.
  line(text) { if (!this.quiet) this.say(text); }

  setTask(job, tag = null) {
    if (this.task?.tag && this.task !== job) this.note('step', 'interrupted', { tag: this.task.tag, result: 'interrupted' });
    if (job && tag) { job = this.tracked(job, tag); job.tag = tag; }
    this.task = job;
  }

  *tracked(job, tag) {
    const result = yield* job;
    this.note('step', result === false ? 'failed' : 'done', { tag, result: result === false ? 'failed' : 'done' });
    return result;
  }

  ready(key, seconds) {
    if ((this.cool[key] ?? -1e9) > this.t) return false;
    this.cool[key] = this.t + seconds; return true;
  }

  // ---- the heartbeat: called 50 times a second -----------------------------------------------
  tick(s) {
    if (this.blind) s.seen = [];          // hands over its eyes (hide and seek): no peeking
    this.s = s; this.t = s.t;
    const jolt = this.prevAcc ? Math.hypot(...s.accel.map((v, i) => v - this.prevAcc[i])) : 0;
    this.prevAcc = s.accel.slice();
    this.feelings();
    this.reflexes(jolt);
    if (this.state === 'ok') {
      this.habits();
      if (!this.task) this.wants();
      this.runTask();
    }
    this.moveBody();
    // remember when it last moved its own legs, arms or head (for telling pokes from self-motion)
    const T = this.targets, P = this.prevTargets;
    let legs = 0, rest = 0;
    for (const k of SERVOS) (k.startsWith('hip') || k.startsWith('ankle') ? (legs += Math.abs(T[k] - P[k])) : (rest += Math.abs(T[k] - P[k])));
    if (legs > 0.002 || this.loco.active) this.lastLegs = this.t;
    if (rest > 0.01 || Math.abs((T.claw ?? 0) - (P.claw ?? 0)) > 0.01) this.lastArms = this.t;
    // what it holds comes along with it (it's just below the camera, in the claw)
    if (this.holding && this.memory[this.holding]) Object.assign(this.memory[this.holding], { seen: this.t, dist: CLAW.reach, bearing: 0 });
    // the claw snapped shut while holding something: it slipped out
    if (this.holding && this.hasClaw && s.claw < CLAW.shut && this.clawTarget < 0) {
      this.note('felt', `I dropped the ${this.holding}`); this.say(`Oops, I dropped the ${this.holding}.`); this.holding = null;
    }
    this.prevTargets = { ...T };
    return this.targets;
  }

  feelings() {
    const f = this.feel, s = this.s;
    f.energy = s.battery;
    const sleepy = this.doing === 'Sleeping';
    f.bored = clamp(f.bored + DT / (sleepy ? 400 : 40));
    f.lonely = clamp(f.lonely + DT / (sleepy ? 400 : 75));
    f.startled = clamp(f.startled - DT * 0.3);
    this.loco.speed = f.energy < 0.2 ? 0.75 : 1;   // tired legs take smaller steps
  }

  // ---- reflexes: instant, they interrupt whatever it was doing --------------------------------
  reflexes(jolt) {
    const s = this.s, f = this.feel;
    const load = s.feet.l + s.feet.r;
    this.lift = load < 0.3 && s.up > 0.6 ? this.lift + DT : 0;
    this.ground = load > 1.5 && s.up > 0.85 ? this.ground + DT : 0;
    this.lowTime = s.up < 0.55 ? this.lowTime + DT : 0;
    const since = this.t - this.stateSince;

    if (this.state === 'ok') {
      if (this.lift > 0.15) return this.enter('lifted');
      if (s.up < Math.cos(0.6)) return this.enter('falling');
      // Its own movements shake the body too (walking, and its feet knocking together when it
      // spins), so pokes only count when its legs are still. A big shove while walking still
      // shows up as a tilt, which the falling reflex catches.
      const limit = this.t - this.lastLegs < 0.8 ? Infinity : this.t - this.lastArms < 0.4 ? 6 : 2.0;
      // and only with its feet on the floor (being lifted jolts it too, but the feet go light)
      if (jolt > limit && load > 1.0 && this.ready('poke', 0.8)) this.poked(s);
      return;
    }
    if (this.state === 'lifted') {
      if (this.ground > 0.3) {
        this.toState('ok'); if (this.ready('landSay', 10)) this.say(pick(['Phew. Floor!', 'Ground again!', 'Back on my feet.']));
        this.note('felt', 'I was put back down on the floor');
        this.cool.poke = this.t + 2;   // the bumps of landing are not pokes
        this.setTask(this.settle()); return;
      }
      if (since > 6 && this.ready('liftTalk', 15)) this.say(pick(['Wheee!', 'Where are we going?', 'Put me down?']));
      return;
    }
    if (this.state === 'falling') {
      if (s.up > 0.95 && since > 0.4) { this.toState('ok'); this.think('Phew, that was close.'); this.note('felt', 'I wobbled but caught myself'); return; }
      if (this.lowTime > 0.6) { this.toState('fallen'); this.say('Oof!'); this.note('felt', 'I fell over and am lying on the floor'); }
      return;
    }
    if (this.state === 'fallen') {
      if (s.up > 0.95 && this.ground > 0.3) {
        this.toState('ok'); this.say('Thank you!'); f.lonely = clamp(f.lonely - 0.4);
        this.note('felt', 'Someone stood me back up');
        this.cool.poke = this.t + 2;
        this.setTask(this.wave('right', 2)); return;
      }
      if (this.ready('help', 12)) {
        this.say(pick(['Uh oh. I fell over.', 'Can you help me up?', "I can't get up by myself."]));
        f.lonely = clamp(f.lonely + 0.05);
      }
    }
  }

  enter(state) {
    this.toState(state);
    this.setTask(null); this.loco.active = false; this.loco.ramp = 0; this.headBusy = false;
    const f = this.feel;
    if (state === 'lifted') {
      f.startled = clamp(f.startled + 0.6); f.lonely = clamp(f.lonely - 0.4); f.bored = clamp(f.bored - 0.3);
      if (this.ready('liftSay', 10)) this.say(pick(['Whoa!', 'Up we go!']));
      this.think("My feet can't feel the floor.");
      this.note('felt', 'Someone picked me up; my feet are off the floor');
    }
    if (state === 'falling') { f.startled = 1; this.say('Whoa!'); this.note('felt', 'I started to fall'); }
    this.attention = null;
  }

  toState(state) { this.state = state; this.stateSince = this.t; this.doing = {
    ok: 'Standing around', lifted: 'Being held up', falling: 'Falling!', fallen: 'Lying on the floor' }[state]; }

  poked(s) {
    this.pokes = (this.pokes ?? 0) + 1;
    const f = this.feel;
    const already = f.startled;
    f.startled = clamp(f.startled + 0.4); f.lonely = clamp(f.lonely - 0.25); f.bored = clamp(f.bored - 0.2);
    this.brace = 0.5;
    // The push came from the side opposite to where the body got shoved.
    const ax = s.accel[0], ay = s.accel[1];
    if (!this.headBusy && Math.hypot(ax, ay) > 0.5) this.attention = { bearing: Math.atan2(-ay, -ax), elevation: 0.1, until: this.t + 1.5 };
    // a little sound now and then, not a line for every poke
    if (this.ready('pokeSay', 6)) this.say(already > 0.6 ? pick(['Okay, okay!', 'Hey, that tickles!']) : pick(['Hey!', 'Boop!']));
    else this.think('Hey...');
    this.note('felt', 'Someone poked me');
  }

  // ---- habits: quick, automatic -------------------------------------------------------------------
  habits() {
    const s = this.s, f = this.feel;
    let mover = null;
    for (const o of s.seen) {
      const m = this.memory[o.name] ?? (this.memory[o.name] = { seen: -1e9, visited: -1e9 });
      if (o.kind === 'robot' && this.t - m.seen > 30) {
        if (!this.quiet && this.state === 'ok' && this.ready(`greet_${o.name}`, 90)) this.say(`Hi, ${o.name}!`);
        this.note('saw', `I see ${o.name}, another robot`, { name: o.name, arrival: true, robot: true });
      } else if (o.kind !== 'robot' && o.name !== 'you' && this.t - m.seen > 20) {
        f.bored = clamp(f.bored - 0.25);
        const first = m.seen < -1e8;
        const many = o.name.endsWith('s');
        if (!this.quiet) this.think(first ? (many ? `Ooh, what are those ${o.name}?` : `Ooh, what's that ${o.name}?`) : (many ? `There are the ${o.name}.` : `There's the ${o.name}.`));
        this.note('saw', first ? `I noticed the ${o.name} for the first time` : `I spotted the ${o.name} again`, { name: o.name, first });
      }
      if (o.name === 'you' && this.t - m.seen > 20) this.note('saw', m.seen < -1e8 ? 'I see a person' : 'A person came into view', { name: 'you', arrival: true });
      Object.assign(m, { seen: this.t, bearing: o.bearing, dist: o.dist, kind: o.kind ?? 'thing' });
      if (o.moving && (!mover || o.speed > mover.speed)) mover = o;
    }
    if (this.headBusy) return;
    if (mover) {
      if (!this.attention || this.attention.name !== mover.name) {
        f.bored = clamp(f.bored - 0.15);
        if (this.ready('moverTalk', 4) && !this.quiet) this.think(`The ${mover.name} is moving!`);
        if (mover.name !== 'you' && this.ready(`moved_${mover.name}`, 6)) this.note('saw', `The ${mover.name} is moving${this.loco.ramp > 0 ? '' : ' (and I am standing still)'}`, { name: mover.name, moving: true });
      }
      this.attention = { name: mover.name, bearing: mover.bearing, elevation: mover.elevation, until: this.t + 1.2 };
      return;
    }
    const you = s.seen.find((o) => o.name === 'you');
    if (you && f.lonely > 0.45 && (!this.attention || this.attention.name === 'you')) {
      this.attention = { name: 'you', bearing: you.bearing, elevation: you.elevation, until: this.t + 0.5 };
    }
    if (this.attention && this.attention.until < this.t) this.attention = null;
    // on guard: sweep the head slowly across the room, like a security camera
    if (this.guard && !this.attention && !this.task) {
      this.attention = { bearing: 1.15 * Math.sin(this.t * 0.35), elevation: 0.08, until: this.t };
      return;
    }
    // now and then, glance somewhere
    if (!this.attention && !this.task && this.ready('glance', 2.5 + Math.random() * 3)) {
      this.attention = { bearing: (Math.random() - 0.5) * 1.6, elevation: (Math.random() - 0.6) * 0.5, until: this.t + 1.2 };
    }
  }

  // ---- wants: what it does when nobody tells it anything ------------------------------------------
  wants() {
    const f = this.feel;
    if (f.energy < 0.05) { this.setTask(this.sleep()); return; }
    if (f.energy < 0.2 && this.ready('tired', 30)) { this.say('My battery is getting low... I feel sleepy.'); this.note('felt', 'My battery is getting low'); }
    if (this.mindBusy) { this.doing = 'Thinking'; return; }
    if (this.guard) { this.doing = 'On guard'; return; }
    if (f.startled > 0.5) { this.doing = 'Recovering from a fright'; return; }
    if (f.lonely > 0.8 && this.ready('lonely', 25)) { if (!this.onWant?.('lonely')) this.setTask(this.seekCompany()); return; }
    if (f.bored > 0.7 && f.energy > 0.2 && this.ready('explore', 6)) { if (!this.onWant?.('bored')) this.setTask(this.explore()); return; }
    this.doing = f.energy < 0.2 ? 'Resting (low battery)' : 'Standing around';
  }

  // ---- commands from you (the AI model will replace this simple word list) -------------------------
  hear(text) {
    const words = text.toLowerCase().match(/[a-z']+/g) ?? [];
    const has = (...w) => w.some((x) => words.includes(x));
    const f = this.feel;
    f.lonely = clamp(f.lonely - 0.5); f.bored = clamp(f.bored - 0.3);
    this.log.unshift({ t: this.t, kind: 'heard', text }); this.log.length = Math.min(this.log.length, 30);
    if (this.state === 'fallen') { this.say('I would, but I fell over. Help me up first?'); return; }
    if (this.state === 'lifted') { this.say("I can't do that while you're holding me!"); return; }
    if (this.doing === 'Sleeping' && !has('wake', 'up')) { this.think('Zzz... (still sleeping)'); return; }
    const lower = text.toLowerCase();
    const named = [...Object.keys(this.memory), ...(this.vocab ?? [])].filter((n) => n !== 'you' && n.includes(' ')).sort((a, b) => b.length - a.length).find((n) => lower.includes(n));
    const thing = named ?? words.map((w) => NAMES[w]).find(Boolean);
    const chat = this.smallTalk(text.toLowerCase(), thing);
    if (chat) {
      this.say(chat.say); this.confused = 0;
      if (chat.job) { this.headBusy = false; this.attention = null; this.setTask(this.fresh(chat.job)); }
      return;
    }
    let job = null;
    if (has('guard', 'guarding')) {
      this.guard = !has('stop', 'off', 'done', 'quit');
      this.say(this.guard ? "On guard! I'll watch the room." : 'Okay, guard mode off.');
      job = this.settle();
    } else if (has('stop', 'stay', 'freeze', 'halt')) job = this.stopNow();
    else if (has('good', 'nice', 'great', 'awesome')) job = this.happy();
    else if (has('hello', 'hi', 'hey', 'wave', 'bye')) job = this.wave('right', 3, has('bye') ? 'Bye bye!' : 'Hi there!');
    else if (has('dance', 'wiggle')) job = this.dance();
    else if (has('sleep', 'rest', 'nap')) job = this.sleep();
    else if (has('wake')) { job = this.settle(); this.say('*yawn* Okay, I am up!'); }
    else if (/hide and seek|hide-and-seek/.test(lower)) job = this.hideAndSeek(thing ?? 'ball');
    else if (/follow me|come with me|follow/.test(lower)) job = this.follow(60);
    else if (has('kick', 'boot')) job = this.kick(thing ?? 'ball');
    else if (/come here|come to me|over here/.test(lower)) job = this.visit('you');
    else if (/back off|go away|give me space|back up/.test(lower)) job = this.walkFor(3, -1);
    else if (thing && this.hasClaw && has('bring', 'fetch')) job = this.bring(thing);
    else if (thing && this.hasClaw && has('grab', 'pick', 'take', 'carry')) job = this.grab(thing);
    else if (this.hasClaw && (has('drop', 'release') || /let (it )?go|put it down/.test(text.toLowerCase()))) job = this.drop();
    else if (thing && has('point')) job = this.pointAt(thing);
    else if (thing && has('find', 'where', 'lost', 'see')) job = this.find(thing);
    else if (thing) job = this.visit(thing);
    else if (has('left')) job = this.turnBy(Math.PI / 2);
    else if (has('right')) job = this.turnBy(-Math.PI / 2);
    else if (has('around', 'spin')) job = this.turnBy(Math.PI);
    else if (has('back', 'backward', 'backwards')) job = this.walkFor(3, -1);
    else if (has('walk', 'forward', 'go', 'come')) job = this.walkFor(4, 1);
    else if (has('look', 'see', 'find')) job = this.lookAround();
    if (!job) {
      // say what it can do, so you're not left guessing
      this.confused = (this.confused ?? 0) + 1;
      this.say(this.confused > 1
        ? 'In this playground I only know simple things. Try: find my keys, dance, keep guard, go to the ball.'
        : pick(["Hmm, I don't know that one yet.", "Sorry, I didn't get that.", 'Huh? Say it another way?']));
      return;
    }
    this.confused = 0;
    if (f.energy < 0.05) { this.say('Too tired... need new batteries.'); return; }
    this.headBusy = false; this.attention = null;
    this.setTask(this.fresh(job));
  }

  // Another robot said something nearby. The thinking brain answers if there is one; otherwise a little
  // small talk, never more than once every 10 s to the same robot (so two robots can't chat forever).
  hearRobot(from, text) {
    this.log.unshift({ t: this.t, kind: 'heard', text: `${from}: ${text}` }); this.log.length = Math.min(this.log.length, 30);
    const o = this.s?.seen.find((x) => x.name === from);
    if (o && !this.headBusy && this.state === 'ok') this.attention = { name: from, bearing: o.bearing, elevation: o.elevation, until: this.t + 2 };
    this.feel.lonely = clamp(this.feel.lonely - 0.2);
    if (this.quiet || this.state !== 'ok' || !this.ready(`chat_${from}`, 10)) return;
    const tl = text.toLowerCase();
    if (/\b(hi|hello|hey)\b/.test(tl)) { if (this.ready(`greet_${from}`, 90)) this.say(`Hi, ${from}!`); }
    else if (/how('?s| is| are)/.test(tl)) this.say(this.smallTalk('how are you', null).say);
    else if (/\?\s*$/.test(tl)) this.say(pick(["Hmm, I don't know!", 'Good question!']));
  }

  // A little small talk for the simple word list (the thinking brain does real conversation).
  smallTalk(text, thing) {
    const f = this.feel, is = (re) => re.test(text);
    const lookAtYou = () => this.lookAt('you');
    if (is(/how('?s| is| are)? (it going|you|things|life|your day)|how you doing|what'?s up|\bsup\b|how do you feel|you ok/)) {
      const mood = f.energy < 0.2 ? "A bit sleepy. My battery's getting low."
        : f.startled > 0.5 ? 'A little jumpy! Something just startled me.'
        : f.lonely > 0.6 ? "Better now that you're here! I was getting lonely."
        : f.bored > 0.6 ? 'Kind of bored, honestly. Want to play?'
        : pick(["Pretty good! Just hanging out on the desk.", "Great! I'm keeping an eye on things.", 'Good! Thanks for asking.']);
      return { say: mood, job: lookAtYou() };
    }
    if (thing) return null;                      // anything about a thing is a command, not small talk
    if (is(/^\s*(what|huh|wha|what\?|sorry)\W*$/)) return { say: this.confused ? "I only know simple words here, like 'dance' or 'find my keys'." : 'I said: ' + (this.bubble.say || 'nothing yet!') };
    if (is(/who are you|what are you|your name|what'?s your name/)) return { say: "I'm a tiny robot, about 8 inches tall. I don't have a name yet!", job: this.wave('right', 2) };
    if (is(/what can you do|help|what do you know|commands/)) return { say: 'I can find your keys, keep guard, walk to things, point, wave, dance and nap!' };
    if (is(/thank|thx|ty\b/)) return { say: pick(["You're welcome!", 'Anytime!', 'Happy to help!']) };
    if (is(/love you|like you|you'?re (cute|cool|awesome|great)/)) return { say: pick(['Aww! I like you too!', 'Yay! :D', "You're the best!"]), job: this.happy() };
    if (is(/joke/)) return { say: pick(['Why did the robot go on vacation? To recharge its batteries!', 'I tried to make a belt out of watches. It was a waist of time.', "What's a robot's favorite snack? Micro-chips!"]) };
    if (is(/bad robot|stupid|dumb/)) return { say: pick(['Sorry... I am still learning.', 'Oops. I will try harder!']) };
    if (is(/^\s*(yes|yeah|yep|ok|okay|cool|nice|alright|sure)\W*$/)) return { say: pick(['Okay!', 'Cool!', ':)']) };
    if (is(/^\s*(no|nope|nah)\W*$/)) return { say: 'Okay, no problem.' };
    if (is(/are you (there|awake|alive)|anyone there/)) return { say: "I'm right here!", job: lookAtYou() };
    if (is(/^\s*(why|when|what|where|how|who|is|are|can|do|does)\b.*\?\s*$/)) return { say: "Good question! My thinking brain isn't connected in this playground, so I only know simple words." };
    return null;
  }

  // ---- with a thinking brain: hearing is instant, understanding takes a moment ------------------
  // Returns true if the body already reacted on its own (the word "stop" works instantly).
  listen(text) {
    const f = this.feel;
    f.lonely = clamp(f.lonely - 0.5); f.bored = clamp(f.bored - 0.3);
    this.log.unshift({ t: this.t, kind: 'heard', text }); this.log.length = Math.min(this.log.length, 30);
    this.note('heard', text);
    if (this.state !== 'ok') return false;
    if (/\b(stop|freeze|halt)\b/i.test(text)) { this.setTask(this.settle()); this.doing = 'Stopping'; return true; }
    // turn its eyes to you while it works out what you meant
    const you = this.s?.seen.find((o) => o.name === 'you');
    if (you && !this.headBusy) this.attention = { name: 'you', bearing: you.bearing, elevation: you.elevation, until: this.t + 2.5 };
    return false;
  }

  // Run one step of a plan from the thinking brain. Returns an error message, or null if started.
  act(step, tag) {
    if (this.state === 'lifted') return "I can't, someone is holding me in the air";
    if (this.state !== 'ok') return "I can't, I'm lying on the floor";
    if (this.feel.energy < 0.05 && step.action !== 'nap') return 'my battery is empty';
    const thing = step.thing, dir = String(step.direction ?? '').toLowerCase();
    const secs = clamp(Number(step.seconds) || 3, 0.5, 8);
    const needThing = ['go_to', 'look_at', 'point_at', 'find', 'grab'];
    if ((step.action === 'grab' || step.action === 'drop') && !this.hasClaw) return "I don't have a claw fitted";
    if (step.action === 'drop' && !this.holding) return "I'm not holding anything";
    if (needThing.includes(step.action) && !thing) return `${step.action} needs a thing`;
    const jobs = {
      go_to: () => this.visit(thing),
      look_at: () => this.lookAt(thing),
      point_at: () => this.pointAt(thing),
      find: () => this.find(thing),
      grab: () => this.grab(thing),
      follow: () => this.follow(clamp(Number(step.seconds) || 60, 5, 300)),
      kick: () => this.kick(thing || 'ball'),
      hide_and_seek: () => this.hideAndSeek(thing || 'ball'),
      drop: () => this.drop(),
      turn: () => this.turnBy(dir.startsWith('l') ? Math.PI / 2 : dir.startsWith('r') ? -Math.PI / 2 : Math.PI),
      walk: () => this.walkFor(secs, dir.startsWith('b') ? -1 : 1),
      look_around: () => this.lookAround(),
      wave: () => this.wave('right', 3),
      cheer: () => this.happy(),
      dance: () => this.dance(),
      nap: () => this.sleep(),
      wait: () => this.idle(secs),
      stop: () => this.settle(),
    };
    if (!jobs[step.action]) return `I don't know how to ${step.action}`;
    this.headBusy = false; this.attention = null;
    this.setTask(this.fresh(jobs[step.action]()), tag);
    return null;
  }

  // ---- doing tasks --------------------------------------------------------------------------------
  runTask() {
    if (!this.task) return;
    const { done } = this.task.next();
    if (done) { this.task = null; this.headBusy = false; this.loco.active = false; }
  }

  moveBody() {
    const T = this.targets, P = this.pose, s = this.s, L = this.loco;
    // arms and head glide toward the pose (servos can't jump)
    for (const k of ['sh_pitch_l', 'sh_roll_l', 'sh_pitch_r', 'sh_roll_r']) T[k] = P[k];
    if (this.state === 'ok') {
      if (this.brace > 0) { this.brace -= DT; T.sh_roll_l = Math.max(T.sh_roll_l, 0.8); T.sh_roll_r = Math.max(T.sh_roll_r, 0.8); }
      // breathing: a tiny sway so it never looks frozen
      const b = 0.04 * Math.sin(this.t * 2 * Math.PI * 0.22);
      T.sh_pitch_l += b; T.sh_pitch_r += b;
    }
    // claw (if fitted): a hobby servo moves about 5 rad/s
    if (this.hasClaw) T.claw = (T.claw ?? 0) + clamp(this.clawTarget - (T.claw ?? 0), -5 * DT, 5 * DT);
    // head: task pose, or whatever has its attention
    let pan = P.neck_pan, tilt = P.neck_tilt;
    if (!this.headBusy && this.attention && this.state === 'ok') {
      pan = clamp(this.attention.bearing, -1.3, 1.3); tilt = clamp(this.attention.elevation, -0.55, 0.55);
    }
    const sleepy = this.feel.energy < 0.2 ? -0.25 : 0;
    const step = 3.5 * DT;
    T.neck_pan += clamp(pan - T.neck_pan, -step, step);
    T.neck_tilt += clamp(tilt + (this.headBusy ? 0 : sleepy) - T.neck_tilt, -step, step);

    // legs
    if (this.state === 'lifted') {           // dangle and kick a little (both feet together, so they don't knock)
      const k = Math.sin(this.t * 2 * Math.PI * 0.9);
      Object.assign(T, { hip_l: 0.2 * k, hip_r: 0.2 * k, ankle_l: 0.15 * k, ankle_r: 0.15 * k,
        sh_roll_l: 0.7, sh_roll_r: 0.7, neck_tilt: -0.45 });
      return;
    }
    if (this.state === 'falling') {          // freeze legs, throw arms forward to catch itself
      Object.assign(T, { hip_l: 0, hip_r: 0, ankle_l: 0, ankle_r: 0, sh_pitch_l: 1.3, sh_pitch_r: 1.3, sh_roll_l: 0.4, sh_roll_r: 0.4 });
      return;
    }
    if (this.state === 'fallen') {
      Object.assign(T, { hip_l: 0, hip_r: 0, ankle_l: 0, ankle_r: 0, sh_pitch_l: 0.3, sh_pitch_r: 0.3, sh_roll_l: 0.3, sh_roll_r: 0.3 });
      return;
    }
    const rate = DT / STEER.fade;
    // carrying something: smaller steps, so the body twists less and it doesn't get swung loose
    const want = L.active && L.spin === this.gait.mode ? L.speed * (L.gentle ?? 1) * (this.holding ? CLAW.carry : 1) : 0;
    L.ramp = L.ramp < want ? Math.min(want, L.ramp + rate) : Math.max(want, L.ramp - rate);
    if (L.ramp > 0 || L.active) {
      this.gait.d.turn = L.turn;
      Object.assign(T, this.gait.step(DT, L.ramp, L.direction, L.active ? L.spin : this.gait.mode));
    } else {
      Object.assign(T, { hip_l: 0, hip_r: 0, ankle_l: 0, ankle_r: 0 });
    }
  }

  // ---- building-block moves (each is a little program that runs one tick at a time) ---------------
  *hold(seconds) { const end = this.t + seconds; while (this.t < end) yield; }

  *glide(seconds, to) {
    const from = {}; for (const k in to) from[k] = this.pose[k];
    const start = this.t;
    while (this.t - start < seconds) {
      const x = 0.5 - 0.5 * Math.cos(Math.PI * (this.t - start) / seconds);
      for (const k in to) this.pose[k] = lerp(from[k], to[k], x);
      yield;
    }
    Object.assign(this.pose, to);
  }

  *fresh(job) {
    const off = Object.keys(REST).some((k) => !k.startsWith('hip') && !k.startsWith('ankle') && Math.abs(this.pose[k] - REST[k]) > 0.05);
    if (off) yield* this.glide(0.3, { sh_pitch_l: 0, sh_roll_l: REST.sh_roll_l, sh_pitch_r: 0, sh_roll_r: REST.sh_roll_r });
    yield* job;
  }

  *stopLegs() { this.loco.active = false; while (this.loco.ramp > 0) yield; }

  *settle() { yield* this.stopLegs(); yield* this.glide(0.5, { ...REST }); this.doing = 'Standing around'; }

  *stopNow() { this.doing = 'Stopping'; this.line('Okay, stopping.'); yield* this.settle(); }

  *walkFor(seconds, direction = 1) {
    this.doing = direction > 0 ? 'Walking forward' : 'Walking backward';
    Object.assign(this.loco, { active: true, spin: 0, direction, turn: 0 });
    yield* this.hold(seconds);
    yield* this.stopLegs();
  }

  *turnBy(angle) {
    this.doing = angle > 0 ? 'Turning left' : 'Turning right';
    const start = this.s.heading; let turned = 0, last = start;
    Object.assign(this.loco, { active: true, spin: Math.sign(angle), direction: 1, turn: 0 });
    while (Math.abs(turned) < Math.abs(angle) - 0.25) {
      if (this.gait.betweenSteps) { turned += wrap(this.s.heading - last); last = this.s.heading; }
      yield;
    }
    yield* this.stopLegs();
  }

  // Walk to something it can see, steering by eye. Checks direction only between steps,
  // because each step twists the body about 30 degrees.
  *goTo(name, near = 0.13) {
    this.headBusy = true;
    const L = this.loco;
    Object.assign(L, { active: true, spin: 0, direction: 1, turn: 0 });
    let lost = 0, first = true;
    const start = this.t;
    while (this.t - start < 45) {
      // personal space: another robot right in the way? stop, ask, and step around if it stays
      const blocking = () => this.s.seen.find((x) => x.kind === 'robot' && x.name !== name && x.dist < 0.25 && Math.abs(x.bearing) < 0.55);
      const inWay = L.spin === 0 && blocking();
      if (inWay) {
        yield* this.stopLegs();
        if (this.ready('excuse', 8)) this.say(`Excuse me, ${inWay.name}!`);
        let waited = 0;
        while (waited < 2.5 && blocking()) { waited += DT; yield; }
        const still = blocking();
        if (still) {
          yield* this.turnBy(-Math.sign(still.bearing || 1) * 0.9);
          yield* this.walkFor(3, 1);
        }
        Object.assign(L, { active: true, spin: 0, direction: 1, turn: 0 }); first = true;
        continue;
      }
      const o = this.s.seen.find((x) => x.name === name);
      if (o) {
        lost = 0;
        this.pose.neck_pan = clamp(o.bearing, -1.3, 1.3); this.pose.neck_tilt = clamp(o.elevation, -0.55, 0.3);
        if (o.dist < near) break;
        if (first || this.gait.betweenSteps) {
          first = false;
          if (L.spin === 0 && Math.abs(o.bearing) > STEER.spinEnter && o.dist > 0.15) L.spin = Math.sign(o.bearing);
          else if (L.spin !== 0 && Math.abs(o.bearing) < STEER.spinExit) L.spin = 0;
          L.turn = clamp(STEER.gain * o.bearing, -STEER.maxTurn, STEER.maxTurn);
        }
      } else if ((lost += DT) > (name === 'you' ? 4 : 2)) {
        yield* this.stopLegs();
        const found = yield* this.search(name);
        if (!found) { this.headBusy = false; return false; }
        Object.assign(L, { active: true, spin: 0 }); lost = 0; first = true;
      }
      yield;
    }
    yield* this.stopLegs();
    this.headBusy = false;
    return true;
  }

  *search(name) {
    if (!this.quiet) this.think(`Where did the ${name} go?`);
    this.headBusy = true;
    for (const [pan, tilt] of [[0.9, -0.2], [-0.9, -0.2], [0, -0.55]]) {
      yield* this.glide(0.7, { neck_pan: pan, neck_tilt: tilt });
      if (this.s.seen.some((x) => x.name === name)) return true;
    }
    // last seen close by? it may be right at its feet
    const m = this.memory[name];
    const small = name !== 'you' && (m?.kind ?? 'thing') === 'thing';     // people and robots aren't at its feet
    if (small && (!m || (m.dist < 0.3 && this.t - m.seen < 120)) && (yield* this.checkFeet(name))) return true;
    this.headBusy = true;
    const dir = m && m.bearing < 0 ? -1 : 1;
    this.pose.neck_pan = 0; this.pose.neck_tilt = -0.35;   // spin looking a little down, so it sees the floor too
    Object.assign(this.loco, { active: true, spin: dir, turn: 0 });
    const start = this.t;
    while (this.t - start < 12) {
      if (this.s.seen.some((x) => x.name === name)) { yield* this.stopLegs(); return true; }
      yield;
    }
    yield* this.stopLegs();
    this.line(`I can't find the ${name}.`);
    return false;
  }

  // Look left and right, then down at the floor in front and to the sides.
  // With a name, it stops as soon as it sees that thing.
  *lookAround(name = null) {
    this.doing = name ? `Looking for the ${name}` : 'Looking around'; this.headBusy = true;
    const found = () => name && this.s.seen.some((x) => x.name === name);
    for (const [pan, tilt] of [[1.2, -0.15], [-1.2, -0.15], [-0.7, -0.55], [0.7, -0.55], [0, -0.55]]) {
      yield* this.glide(0.8, { neck_pan: pan, neck_tilt: tilt });
      if (found()) break;
    }
    this.headBusy = false;
    return !name || found();
  }

  // Things right at its feet are below what the camera can see, even looking straight down:
  // take a couple of steps back and look down.
  *checkFeet(name) {
    this.doing = `Checking by my feet for the ${name}`;
    yield* this.walkFor(2.5, -1);
    this.headBusy = true;
    for (const pan of [0, -0.6, 0.6]) {
      yield* this.glide(0.6, { neck_pan: pan, neck_tilt: -0.55 });
      if (this.s.seen.some((x) => x.name === name)) { this.headBusy = false; return true; }
    }
    this.headBusy = false;
    return false;
  }

  *visit(name) {
    const you = name === 'you';
    this.doing = you ? 'Coming to you' : `Going to the ${name}`;
    if (!this.s.seen.some((x) => x.name === name)) {
      yield* this.lookAround(name);
      this.headBusy = true;
      if (!this.s.seen.some((x) => x.name === name) && !(yield* this.search(name))) return false;
    }
    this.doing = you ? 'Coming to you' : `Going to the ${name}`;
    if (!you) this.line(pick([`Going to the ${name}!`, `Okay, the ${name}.`, `On my way.`]));
    if (!(yield* this.goTo(name, you ? 0.3 : 0.13))) return false;
    if (you) { this.headBusy = true; yield* this.glide(0.6, { neck_pan: 0, neck_tilt: 0.5 }); yield* this.hold(0.8); this.headBusy = false; return true; }
    yield* this.examine(name);
    return true;
  }

  *lookAt(name) {
    this.doing = `Looking at the ${name === 'you' ? 'you' : name}`;
    yield* this.stopLegs();
    let o = this.s.seen.find((x) => x.name === name);
    if (!o) { yield* this.lookAround(name); o = this.s.seen.find((x) => x.name === name); }
    if (!o) return false;
    this.headBusy = true;
    const start = this.t;
    while (this.t - start < 2) {
      o = this.s.seen.find((x) => x.name === name) ?? o;
      this.pose.neck_pan = clamp(o.bearing, -1.3, 1.3); this.pose.neck_tilt = clamp(o.elevation, -0.55, 0.55);
      yield;
    }
    this.headBusy = false;
    return true;
  }

  // Look for something without walking over: look around, turn on the spot if needed, then point.
  *find(name) {
    this.doing = `Looking for the ${name}`;
    this.line(`Let me look for the ${name}!`);
    yield* this.stopLegs();
    if (!this.s.seen.some((x) => x.name === name)) yield* this.lookAround(name);
    if (!this.s.seen.some((x) => x.name === name)) {
      this.headBusy = true;
      const found = yield* this.search(name);
      this.headBusy = false;
      if (!found) return false;
    }
    return yield* this.pointAt(name);
  }

  // Pick something up with the claw: walk up, line up, open wide, creep the last bit, squeeze.
  // The last few centimetres are done blind: things that close are below the camera's view.
  *grab(name) {
    if (!this.hasClaw) { this.line("I don't have a claw."); return false; }
    if (this.holding === name) return true;
    if (this.holding) yield* this.drop();
    this.doing = `Picking up the ${name}`;
    const seen = () => this.s.seen.find((x) => x.name === name);
    for (let attempt = 0; attempt < 2; attempt++) {
      this.clawTarget = 0;
      if (!seen()) {
        yield* this.lookAround(name);
        this.headBusy = true;
        if (!seen() && !(yield* this.search(name))) { this.headBusy = false; return false; }
      }
      if (!(yield* this.goTo(name, CLAW.stopAt))) return false;
      this.doing = `Picking up the ${name}`;
      // look down at it and line up
      this.headBusy = true;
      yield* this.glide(0.4, { neck_pan: 0, neck_tilt: -0.55 });
      let o = seen();
      if (o && Math.abs(o.bearing) > CLAW.aim) {
        yield* this.turnBy(o.bearing);
        yield* this.hold(0.3);
        o = seen() ?? o;
      }
      if (!o) { this.headBusy = false; continue; }
      // open (wide for big things, less for small flat ones) and creep up so it sits between the jaws
      this.clawTarget = CLAW.open[name] ?? 1.0;
      yield* this.hold(0.4);
      yield* this.creep(o.dist - CLAW.reach);
      this.clawTarget = -0.4;
      yield* this.hold(0.8);
      this.headBusy = false;
      if (this.s.claw > CLAW.empty) {
        this.holding = name;
        this.line(pick([`Got the ${name}!`, `I've got it!`]));
        return true;
      }
      // missed: open, back up, and try again
      this.clawTarget = 1.0;
      yield* this.walkFor(1.2, -1);
      this.clawTarget = 0;
    }
    this.line(`I couldn't grab the ${name}.`);
    return false;
  }

  // Follow you around: keep about 40 cm away, turn to face you, wait when close.
  *follow(seconds = 60) {
    this.doing = 'Following you';
    const L = this.loco, start = this.t;
    let lost = 0;
    this.headBusy = true;
    while (this.t - start < seconds) {
      const you = this.s.seen.find((x) => x.name === 'you');
      if (you) {
        lost = 0;
        this.pose.neck_pan = clamp(you.bearing * 0.5, -1.0, 1.0); this.pose.neck_tilt = clamp(you.elevation, -0.3, 0.55);
        if (you.dist > 0.5 || Math.abs(you.bearing) > 0.9) Object.assign(L, { active: true, direction: 1 });
        else if (you.dist < 0.38 && Math.abs(you.bearing) < 0.5) L.active = false;
        if (L.active && (this.gait.betweenSteps || L.ramp === 0)) {
          if (L.spin === 0 && Math.abs(you.bearing) > STEER.spinEnter) L.spin = Math.sign(you.bearing);
          else if (L.spin !== 0 && Math.abs(you.bearing) < STEER.spinExit) L.spin = 0;
          L.turn = clamp(STEER.gain * you.bearing, -STEER.maxTurn, STEER.maxTurn);
        }
      } else if ((lost += DT) > 2.5) {
        yield* this.stopLegs();
        this.line(pick(['Where did you go?', 'Wait for me!']));
        if (!(yield* this.search('you'))) break;
        lost = 0; this.headBusy = true;
      }
      yield;
    }
    yield* this.stopLegs();
    this.headBusy = false;
    return true;
  }

  // Kick a ball (or nudge a thing): walk up, line up, and keep walking right through it.
  *kick(name = 'ball') {
    this.doing = `Kicking the ${name}`;
    if (!this.s.seen.some((x) => x.name === name) && !(yield* this.lookAround(name)) && !(yield* this.search(name))) return false;
    if (!(yield* this.goTo(name, 0.2))) return false;
    this.headBusy = true;
    yield* this.glide(0.3, { neck_pan: 0, neck_tilt: -0.5 });
    const o = this.s.seen.find((x) => x.name === name);
    if (o && Math.abs(o.bearing) > 0.2) yield* this.turnBy(o.bearing);
    this.line(pick(['Here goes!', 'Kick!', 'Watch this!']));
    yield* this.walkFor(7, 1);
    this.headBusy = false;
    return true;
  }

  // Hide and seek: face away and count to ten while you hide the thing, then go looking for it.
  *hideAndSeek(name = 'ball') {
    this.doing = 'Playing hide and seek';
    this.say(`Okay! Hide the ${name}, and I'll count to ten.`);
    yield* this.turnBy(Math.PI);
    this.headBusy = true;
    yield* this.glide(0.6, { neck_pan: 0, neck_tilt: -0.55, sh_pitch_l: 2.4, sh_pitch_r: 2.4, sh_roll_l: 0.35, sh_roll_r: 0.35 });   // hands over its eyes
    this.blind = true; this.s.seen = [];
    for (let i = 1; i <= 10; i++) { this.say(`${i}...`); yield* this.hold(1.0); }
    this.blind = false;
    delete this.memory[name];          // no peeking: forget where it was
    yield* this.glide(0.6, { ...REST });
    this.headBusy = false;
    this.say('Ready or not, here I come!');
    yield* this.turnBy(Math.PI);
    const found = yield* this.find(name);
    if (found === false) { this.say(`You win! Where did you hide the ${name}?`); return false; }
    this.say(pick([`Found the ${name}!`, 'Found it! My turn to hide next?']));
    yield* this.happy();
    return true;
  }

  // Fetch something and bring it to you.
  *bring(name) {
    if (!(yield* this.grab(name))) return false;
    if (!(yield* this.visit('you'))) return false;
    return yield* this.drop();
  }

  // Walk straight ahead about this far (metres), by time: it's too close to see.
  *creep(metres) {
    if (metres <= 0.005) return;
    this.doing = 'Inching closer';
    const c = CLAW.creep;
    let secs = c[c.length - 1][1] + (metres - c[c.length - 1][0]) / 0.016;
    for (let i = 1; i < c.length; i++) {
      if (metres <= c[i][0]) { secs = c[i - 1][1] + (c[i][1] - c[i - 1][1]) * (metres - c[i - 1][0]) / (c[i][0] - c[i - 1][0]); break; }
    }
    // small, slow steps: each step twists the body, and a big twist swats light things away
    Object.assign(this.loco, { active: true, spin: 0, direction: 1, turn: 0, gentle: CLAW.gentle });
    yield* this.hold(secs);
    yield* this.stopLegs();
    this.loco.gentle = 1;
  }

  *drop() {
    if (!this.hasClaw) return false;
    this.doing = 'Letting go';
    yield* this.stopLegs();
    this.clawTarget = 1.0;
    yield* this.hold(0.5);
    const had = this.holding;
    this.holding = null;
    yield* this.walkFor(1.2, -1);
    if (had && this.memory[had]) Object.assign(this.memory[had], { seen: this.t, dist: CLAW.reach + 0.04, bearing: 0 });
    if (had) this.note('did', `I put the ${had} down right in front of me`);
    this.clawTarget = 0;
    if (had) this.line(pick([`There's the ${had}.`, 'There you go!']));
    return true;
  }

  *idle(seconds) { this.doing = 'Waiting'; yield* this.stopLegs(); yield* this.hold(seconds); }

  *examine(name) {
    this.doing = `Looking at the ${name}`;
    this.headBusy = true;
    yield* this.glide(0.5, { neck_tilt: -0.5 });
    this.memory[name].visited = this.t;
    this.feel.bored = clamp(this.feel.bored - 0.5);
    this.line(pick([`A ${name}!`, `Hello, ${name}.`, `Found the ${name}!`]));
    yield* this.hold(1.0);
    this.headBusy = false;
    yield* this.glide(0.5, { neck_tilt: 0 });
  }

  *explore() {
    this.doing = 'Exploring';
    const known = Object.entries(this.memory).filter(([n, m]) => n !== 'you' && (m.kind ?? 'thing') === 'thing');
    if (!known.length || Math.random() < 0.25) {
      this.think("I'm bored. What's around here?");
      yield* this.lookAround();
    }
    const options = Object.entries(this.memory).filter(([n, m]) => n !== 'you' && (m.kind ?? 'thing') === 'thing');
    if (!options.length) { this.feel.bored = clamp(this.feel.bored - 0.2); return; }
    options.sort((a, b) => a[1].visited - b[1].visited);
    const [name] = options[0];
    this.think(`I'm bored. Let's go check out the ${name}.`);
    yield* this.visit(name);
  }

  *seekCompany() {
    this.doing = 'Looking for you';
    this.feel.lonely = clamp(this.feel.lonely - 0.3);
    const you = this.s.seen.find((o) => o.name === 'you');
    if (!you) { this.think("It's quiet. Is anyone there?"); yield* this.lookAround(); }
    yield* this.wave('right', 3, pick(['Hello? Anybody there?', 'Hiii! Play with me?', 'Hey! Over here!']));
  }

  *wave(arm = 'right', times = 3, words = null) {
    this.doing = 'Waving';
    yield* this.stopLegs();
    if (words) this.line(words);
    const r = arm === 'left' ? 'sh_roll_l' : 'sh_roll_r', p = arm === 'left' ? 'sh_pitch_l' : 'sh_pitch_r';
    yield* this.glide(0.45, { [r]: 2.3, [p]: 0.25 });
    for (let i = 0; i < times; i++) { yield* this.glide(0.22, { [r]: 2.7 }); yield* this.glide(0.22, { [r]: 2.0 }); }
    yield* this.glide(0.45, { [r]: REST[r], [p]: 0 });
  }

  *pointAt(name) {
    this.doing = `Pointing at the ${name}`;
    yield* this.stopLegs();
    let o = this.s.seen.find((x) => x.name === name);
    if (!o) { yield* this.lookAround(name); o = this.s.seen.find((x) => x.name === name); }
    if (!o) { this.line(`I don't see a ${name}.`); return false; }
    const left = o.bearing > 0, side = left ? 'l' : 'r';
    this.headBusy = true; this.pose.neck_pan = clamp(o.bearing, -1.3, 1.3);
    yield* this.glide(0.6, { [`sh_pitch_${side}`]: 1.45, [`sh_roll_${side}`]: clamp(Math.abs(o.bearing) * 1.1, 0.05, 1.4) });
    this.line(name.endsWith('s') ? `There are the ${name}!` : `There's the ${name}!`);
    yield* this.hold(1.5);
    this.headBusy = false;
    yield* this.glide(0.5, { [`sh_pitch_${side}`]: 0, [`sh_roll_${side}`]: REST[`sh_roll_${side}`] });
  }

  *happy() {
    this.doing = 'Feeling happy';
    this.feel.lonely = 0; this.feel.bored = clamp(this.feel.bored - 0.3);
    this.line(pick(['Yay!', 'Thank you!', ':D']));
    yield* this.stopLegs();
    for (let i = 0; i < 3; i++) {
      yield* this.glide(0.18, { sh_roll_l: 1.0, sh_roll_r: 1.0 });
      yield* this.glide(0.18, { sh_roll_l: 0.3, sh_roll_r: 0.3 });
    }
    yield* this.glide(0.3, { sh_roll_l: REST.sh_roll_l, sh_roll_r: REST.sh_roll_r });
  }

  *dance() {
    this.doing = 'Dancing'; this.line('Dance time!');
    yield* this.stopLegs();
    this.headBusy = true;
    const start = this.t;
    while (this.t - start < 5) {
      const k = Math.sin((this.t - start) * 2 * Math.PI * 1.2);
      Object.assign(this.pose, { sh_pitch_l: 0.9 * k, sh_pitch_r: -0.9 * k, sh_roll_l: 0.5, sh_roll_r: 0.5, neck_pan: 0.35 * k, neck_tilt: 0.1 });
      yield;
    }
    this.headBusy = false;
    yield* this.glide(0.4, { ...REST });
    this.feel.bored = clamp(this.feel.bored - 0.4);
  }

  *sleep() {
    this.doing = 'Sleeping';
    yield* this.stopLegs();
    this.headBusy = true;
    yield* this.glide(1.2, { ...REST, neck_tilt: -0.55 });
    const tired = this.feel.energy < 0.3, start = this.t;
    while (tired ? this.feel.energy < 0.3 : this.t - start < 10) {
      if (this.ready('zzz', 4)) this.think('Zzz...');
      yield;
    }
    this.line(tired ? '*yawn* New batteries! I feel great.' : '*yawn* That was a nice nap.');
    this.headBusy = false;
    yield* this.glide(0.8, { ...REST });
  }
}
