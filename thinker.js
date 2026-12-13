// The thinking brain: an AI model that decides what to say and do.
//
// It sits on top of the body brain (brain.js). The body runs 50 times a second no matter what.
// The thinking brain thinks all the time, in two lanes:
//   - the fast lane wakes up at once when something happens (you talk, a friend messages it, it
//     falls or gets picked up, a job finishes, a timer goes off, something moves while on guard);
//   - the background lane keeps a stream of thoughts going in quiet moments, as often as the day's
//     free allowance allows (see Budget), faster when things are happening, slower when asleep.
// Each thought is one message to the model: how it feels, what it sees (plus a picture from its
// eye camera), what just happened, its recent thoughts and what it knows. The answer says what to
// say, what to do, messages for friends, and things to remember. While it waits, the body keeps
// living: it looks at you, keeps its balance, and reflexes always win.

const BODY_ACTIONS = {
  go_to: 'walk over to a thing (set "thing"). Use thing "you" to come to the person.',
  find: 'look for a thing without walking over, turning around if needed, and point at it when found (set "thing")',
  look_at: 'turn your head to look at a thing (set "thing")',
  point_at: 'point your arm at a thing (set "thing")',
  turn: 'turn your whole body (set "direction" to left, right or around)',
  walk: 'walk straight (set "direction" to forward or backward, and "seconds" 1 to 6)',
  look_around: 'look left and right, and down at the floor, to see what is near you',
  follow: 'follow the person around for a while, staying close (set "seconds", default 60)',
  kick: 'kick a ball (or nudge a thing) by walking right through it (set "thing")',
  hide_and_seek: 'play hide and seek: face away and count to ten while the person hides a thing, then look for it (set "thing")',
  wave: 'wave your arm',
  cheer: 'flap both arms happily',
  dance: 'dance for about 5 seconds',
  nap: 'take a short nap',
  wait: 'stand still (set "seconds")',
  stop: 'stop moving and stand still',
};
const CLAW_ACTIONS = {
  grab: 'pick up a thing with your claw (set "thing"). You walk up to it, line up and squeeze. You drag it along as you walk.',
  drop: 'let go of what your claw is holding',
};
const MIND_ACTIONS = {
  guard_on: 'start guard mode: stay where you are and watch the room, and report anything that happens',
  guard_off: 'stop guard mode',
  set_timer: 'start a timer (set "seconds", and "about" to what it is for). You will be told when it goes off.',
};
const ACTIONS = { ...BODY_ACTIONS, ...CLAW_ACTIONS, ...MIND_ACTIONS };
const actionsFor = (claw) => ({ ...BODY_ACTIONS, ...(claw ? CLAW_ACTIONS : {}), ...MIND_ACTIONS });

function planSchema(claw) {
  const schema = structuredClone(PLAN_SCHEMA);
  schema.properties.do.items.properties.action.enum = Object.keys(actionsFor(claw));
  return schema;
}

export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    thought: { type: 'string', description: 'one short private thought, in your own words' },
    say: { type: 'string', description: 'what to say out loud, short. Empty if nothing to say.' },
    do: {
      type: 'array',
      description: 'steps to do in order. Empty keeps doing what you are already doing.',
      items: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: Object.keys(ACTIONS) },
          thing: { type: 'string' },
          direction: { type: 'string' },
          seconds: { type: 'number' },
          about: { type: 'string' },
        },
        required: ['action'],
      },
    },
    messages: {
      type: 'array',
      description: 'text messages to send to friends (other AIs). Usually empty.',
      items: { type: 'object', properties: { to: { type: 'string' }, text: { type: 'string' } }, required: ['to', 'text'] },
    },
    remember: {
      type: 'array',
      description: 'names, facts or tricks worth keeping for later',
      items: { type: 'object', properties: { word: { type: 'string' }, means: { type: 'string' } }, required: ['word', 'means'] },
    },
    then: { type: 'string', enum: ['done', 'check'], description: '"check" to look again and decide more after the steps finish' },
  },
  required: ['thought', 'say', 'do', 'then'],
};

export function systemPrompt({ claw = false } = {}) {
  const hands = claw
    ? 'You have a small claw low on your front, just above the floor: you can grab small things on the floor (a ball, a block, keys) and drag them along as you walk. Your arms are too short to reach the floor.'
    : "You have no hands, so you can't pick things up.";
  return `You are the mind of a small walking robot, about 21 cm (8 inches) tall, with a webcam for a head, two arms, and two short legs that shuffle. ${hands} You live on a desk or the floor with the person you belong to.

Your body runs on its own: it keeps its balance, reacts to pokes and falls by itself, and has feelings (energy, boredom, loneliness). You think all the time. Sometimes you're woken because something happened; other times it's just a quiet moment, and you get to think about whatever you like. Each message tells you how you feel, what you see (with a picture from your eye camera), what happened, and your recent thoughts.

You are a helpful little desk buddy: you find lost things, keep guard, keep timers, answer questions, and keep the person company. Personality: curious, cheerful, warm and a bit playful.

Rules:
- Keep "say" short, usually under 15 words. In quiet moments, usually say nothing out loud; a thought is enough. Never repeat a thought you just had: let your thinking move on.
- In a quiet moment while you're busy with steps, leave "do" empty so you carry on; only change plans for a good reason.
- Use things by their short name (for example "ball", "cup", "block", "keys", "you"). To reach or find something you can't see right now, still use its name: your body will look around and turn to search for it.
- "do" lists steps that run in order. A list with steps replaces whatever you were doing. An empty list keeps doing what you're already doing.
- Set "then" to "check" only if you must look again after the steps finish to decide something (for example to report what you found). After go_to you have arrived; you don't need to check.
- Things right at your feet are below your camera's view. If you just walked to something, it's still there by your feet.
- If asked where something is, use find. If asked a question, answer it briefly out loud.
- For a timer, use set_timer with the time in seconds. When it goes off, tell the person (go to them if they're far).
- On guard, stay put and watch; report anything that moves or anyone who shows up, to the person or to a friend. When the person comes back, tell them right away what happened while they were gone.
- Other robots may share the room. They hear you when you talk near them, and you hear them. Chat with them a little if you like, but keep it short, don't go back and forth forever, and the person always comes first.
- Friends are other AIs you can text with "messages". Answer them when they write to you, but don't send thank-you or goodbye messages just to be polite.
- Put names, facts or tricks worth keeping in "remember".
- If you can't do something (you fell over, someone is holding you), say so kindly.
- Your feelings are real to you: when bored, do something interesting or useful (explore, check on things, look for something to do); when lonely, go to the person or talk to them.
- Never drop a job the person gave you just because you're bored; finish it first.
- Don't dance unless the person asks, or something really exciting happened.
- Your body already makes its own little reaction sounds (like "Whoa!" or "Hey!"). Don't repeat them; only speak when you have something new to say.

${claw ? '- To bring something to the person: grab it, go_to you, then drop it.\n' : ''}
Actions:
${Object.entries(actionsFor(claw)).map(([k, v]) => `- ${k}: ${v}`).join('\n')}

Answer with JSON only: {"thought": "...", "say": "...", "do": [...], "messages": [], "remember": [], "then": "done"}`;
}
export const SYSTEM = systemPrompt();

// What the vision system calls each thing it can recognize.
const LABELS = {
  ball: 'a small red ball', cup: 'a yellow cup', block: 'a green block', keys: 'a set of keys with a blue key fob',
  you: 'the person; from down here you mostly see their legs and sneakers',
};
const PEOPLE = ['me', 'person', 'human', 'friend', 'user', 'yourself', 'owner'];

const level = (x) => (x < 0.25 ? 'no' : x < 0.5 ? 'a little' : x < 0.75 ? 'quite' : 'very');
const deg = (rad) => Math.round((rad * 180) / Math.PI);
const ago = (s) => (s < 1 ? 'just now' : s < 90 ? `${Math.round(s)} s ago` : `${Math.round(s / 60)} min ago`);
function where(o) {
  const a = deg(o.bearing);
  const side = Math.abs(a) < 8 ? 'straight ahead' : `${Math.abs(a)} degrees to my ${a > 0 ? 'left' : 'right'}`;
  return `${side}, ${Math.round(o.dist * 100)} cm away${o.moving ? ', moving' : ''}`;
}
function describe(step) {
  const bits = [step.action];
  if (step.thing) bits.push(step.thing);
  if (step.direction) bits.push(step.direction);
  if (step.seconds) bits.push(`${step.seconds} s`);
  if (step.about) bits.push(`(${step.about})`);
  return bits.join(' ');
}

// ---- the daily allowance --------------------------------------------------------------------------
// Free plans allow so many requests per model per day (Google resets them at midnight, Pacific time).
// Budget counts what was used today and works out how often the background lane may think so the
// allowance lasts until bedtime (or until the reset, if it runs all day), keeping some back for
// when you talk to it.
export class Budget {
  constructor({ perDay = {}, awakeHours = 12, reserve = 0.15, minGap = 6, saved = null, now = () => Date.now() } = {}) {
    Object.assign(this, { perDay, awakeHours, reserve, minGap, now });
    this.started = now();
    this.counts = saved?.day === this.day() ? { ...saved.counts } : {};
  }
  day() { return new Date(this.now()).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); }
  rollover() { if (this.counts.__day !== this.day()) this.counts = { __day: this.day() }; }
  used(model) { this.rollover(); return this.counts[model] ?? 0; }
  left(model) { return Math.max(0, (this.perDay[model] ?? Infinity) - this.used(model)); }
  spend(model) { this.rollover(); this.counts[model] = (this.counts[model] ?? 0) + 1; }
  // Seconds until it resets (next midnight, Pacific time).
  untilReset() {
    const now = this.now();
    const pt = new Date(new Date(now).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }));
    const midnight = new Date(pt); midnight.setHours(24, 0, 0, 0);
    return (midnight - pt) / 1000;
  }
  // Seconds to wait before the next background thought. activity: 0.5 = lots going on, 2 = asleep.
  gap(model, activity = 1) {
    const awakeLeft = this.awakeHours >= 24 ? Infinity : this.started / 1000 + this.awakeHours * 3600 - this.now() / 1000;
    const timeLeft = Math.max(60, Math.min(this.untilReset(), awakeLeft));
    const spendable = this.left(model) - this.reserve * (this.perDay[model] ?? 0);
    if (spendable < 1) return Infinity;                      // save the rest for when you talk to it
    return Math.max(this.minGap, (timeLeft / spendable) * activity);
  }
  toJSON() { return { day: this.day(), counts: this.counts }; }
}

export class Thinker {
  // fast / background: ask functions from llm.js makeAsk() (background may be the same as fast).
  // fastModel / backgroundModel: their model names, for the budget.
  // look: async () => base64 JPEG of the eye camera (or null).
  // memory: what it knew before (from a file); onMemory(memory) is called to save it.
  // friends: { name: 'who they are' } other AIs it can text; onMessage(to, text) sends one.
  // settings: { continuous, demoGap, clock }.  onLog(entry) reports thinking (for a screen or video).
  constructor({ brain, fast, background = null, fastModel = 'fast', backgroundModel = 'background', budget = null,
    look = null, memory = null, onMemory = () => {}, friends = {}, onMessage = () => {}, settings = {}, onLog = () => {} }) {
    this.brain = brain; this.fast = fast; this.background = background ?? fast;
    this.models = { fast: fastModel, background: background ? backgroundModel : fastModel };
    this.budget = budget ?? new Budget();
    this.look = look; this.friends = friends; this.onMessage = onMessage; this.onMemory = onMemory; this.onLog = onLog;
    this.settings = { continuous: true, demoGap: null, clock: () => new Date(), ...settings };
    this.memory = memory ?? {};
    this.memory.words ??= {}; this.memory.diary ??= [];
    this.happened = [];
    this.plan = []; this.step = null; this.then = 'done'; this.chain = 0; this.unfinished = null;
    this.busy = null; this.pending = null; this.controller = null;
    this.timers = [];
    // (no "ooh, what's that?" thoughts in the first 15 s: when it wakes up, everything is new)
    this.last = { any: brain.t, felt: -1e9, saw: brain.t, want: -1e9, failed: -1e9, moved: -1e9, friend: {} };
    this.nextQuiet = brain.t + 4;
    this.backoffUntil = -1e9;
    this.tags = 0;
    this.stats = { calls: 0, ms: 0, errors: 0, tokens: 0, background: 0 };
    brain.quiet = true;
    brain.onWant = (want) => this.want(want);
  }

  // ---- inputs ----------------------------------------------------------------------------------
  hear(text) {
    if (this.brain.listen(text)) { this.plan = []; this.step = null; this.unfinished = null; }
    this.trigger({ kind: 'heard', why: `You just said: "${text}"`, words: text, priority: 3 });
  }

  // Another robot in the room said something within earshot.
  hearRobot(from, text) {
    const t = this.brain.t;
    this.brain.hearRobot(from, text);
    this.remember(t, `${from} (another robot) said: "${text}"`);
    // keep robot chatter short: at most 4 replies a minute, and not to the same robot within 8 s
    this.robotChat = (this.robotChat ?? []).filter((x) => t - x < 60);
    if (this.robotChat.length >= 4 || t - (this.last.robot?.[from] ?? -1e9) < 8) return;
    this.robotChat.push(t); (this.last.robot ??= {})[from] = t;
    this.trigger({ kind: 'robot', why: `${from}, another robot, just said: "${text}"`, priority: 2, from });
  }

  // A text from another AI (for example Fletcher, on the computer).
  receive(from, text) {
    const t = this.brain.t;
    this.remember(t, `${from} texted me: "${text}"`);
    this.brain.note('message', text, { from });
    this.trigger({ kind: 'message', why: `My friend ${from} just texted me: "${text}"`, priority: 3, from });
  }

  // The body's wants ask the thinking brain first.
  want(want) {
    const t = this.brain.t;
    if (this.busy || this.step || this.plan.length || t < this.backoffUntil || t - this.last.want < 25) return false;
    this.last.want = t;
    const why = want === 'bored' ? "I'm feeling bored. What would be fun to do?" : "I'm feeling lonely. I want company.";
    this.trigger({ kind: 'want', why, priority: 1 });
    return true;
  }

  // Called once per control tick, right after brain.tick().
  tick() {
    const b = this.brain, t = b.t;
    for (const e of b.events.splice(0)) this.absorb(e, t);
    if (!this.step && this.plan.length && b.state === 'ok' && !this.busy) this.next();
    if (this.unfinished && b.state === 'ok' && !b.task && !this.busy && !this.plan.length) {
      const what = this.unfinished; this.unfinished = null;
      this.trigger({ kind: 'resume', why: `I'm okay again. I had been trying to: ${what}.`, priority: 2 });
    }
    for (const timer of this.timers.filter((x) => x.at <= t)) {
      this.timers = this.timers.filter((x) => x !== timer);
      this.remember(t, `My timer for "${timer.about}" went off`);
      this.trigger({ kind: 'timer', why: `My timer for "${timer.about}" just went off!`, priority: 3 });
    }
    // the stream of thoughts in quiet moments
    if (this.settings.continuous && !this.busy && t >= this.nextQuiet) {
      this.nextQuiet = t + this.quietGap();
      if (Number.isFinite(this.nextQuiet)) this.trigger({ kind: 'quiet', why: 'Nothing special just happened. This is a quiet moment to think.', priority: 0, lane: 'background' });
      else this.nextQuiet = t + 60;
    }
    b.mindBusy = !!(this.busy && this.busy.priority > 0) || !!this.step || this.plan.length > 0;
  }

  // How long until the next quiet thought: the budget sets the pace; activity speeds it up or down.
  quietGap() {
    const b = this.brain, f = b.feel, t = b.t;
    const lively = t - this.last.any < 20 || f.bored > 0.6 || f.lonely > 0.6 || (b.s?.seen ?? []).some((o) => o.moving) || b.guard;
    const activity = b.doing === 'Sleeping' ? 3 : this.step ? 1.5 : lively ? 0.5 : 1;
    const paced = this.budget.gap(this.models.background, activity);
    if (!Number.isFinite(paced)) return paced;                 // today's allowance is used up: rest
    if (this.settings.demoGap) return this.settings.demoGap * activity;
    return paced;
  }

  absorb(e, t) {
    const b = this.brain;
    if (e.kind === 'heard') return this.remember(t, `You said: "${e.text}"`);
    if (e.kind === 'said') return this.remember(t, `I said: "${e.text}"`);
    if (e.kind === 'message') return;
    if (e.kind === 'did') return this.remember(t, e.text);
    if (e.kind === 'felt') {
      this.remember(t, e.text);
      if (/started to fall|caught myself/.test(e.text)) return;   // wait to see how the fall ends
      const big = !/poked/.test(e.text);
      if (t - this.last.felt > (big ? 8 : 25)) { this.last.felt = t; this.trigger({ kind: 'felt', why: e.text, priority: 2 }); }
      return;
    }
    if (e.kind === 'saw') {
      this.remember(t, e.text);
      if (b.guard && (e.moving || e.arrival) && t - this.last.moved > 8) {
        this.last.moved = t; this.trigger({ kind: 'guard', why: `I'm on guard and: ${e.text}`, priority: 2 });
      } else if (e.arrival && t - this.last.saw > 15) {
        this.last.saw = t; this.trigger({ kind: 'saw', why: e.text, priority: 1 });
      } else if (e.first && e.name !== 'you' && t - this.last.saw > 15 && !this.step && !this.plan.length) {
        this.last.saw = t; this.trigger({ kind: 'saw', why: e.text, priority: 1 });
      }
      return;
    }
    if (e.kind === 'step' && this.step && e.tag === this.step.tag) {
      const what = describe(this.step.step);
      this.step = null;
      if (e.result === 'done') {
        this.remember(t, `I finished: ${what}`);
        if (!this.plan.length && this.then === 'check') {
          this.then = 'done';
          this.trigger({ kind: 'check', why: `I finished: ${what}. Look and decide what's next.`, priority: 2 });
        }
      } else if (e.result === 'failed') {
        this.remember(t, `I tried but couldn't: ${what}`);
        this.plan = [];
        if (t - this.last.failed > 5 && this.chain < 4) { this.last.failed = t; this.chain++; this.trigger({ kind: 'failed', why: `I couldn't ${what}.`, priority: 2 }); }
      } else {
        this.remember(t, `I got interrupted while doing: ${what}`);
        if (b.state !== 'ok') this.unfinished = [what, ...this.plan.map(describe)].join(', then ');
        this.plan = [];
      }
    }
  }

  remember(t, text) {
    this.happened.push({ t, text });
    if (this.happened.length > 50) this.happened.splice(0, this.happened.length - 50);
  }

  // ---- deciding --------------------------------------------------------------------------------
  trigger(reason) {
    const t = this.brain.t;
    if (reason.kind === 'message') {
      // Two AIs can chat forever; answer the same friend at most every 8 seconds.
      const lastAt = this.last.friend[reason.from] ?? -1e9;
      if (t - lastAt < 8) { reason.priority = 1; }
    }
    if (this.busy) {
      // Something more important came up: drop the slower thought and start again.
      if (reason.priority > this.busy.priority && this.busy.priority < 3) this.controller?.abort();
      if (reason.priority > 0 && (!this.pending || reason.priority >= this.pending.priority)) this.pending = reason;
      return;
    }
    if (t < this.backoffUntil && reason.priority < 3) return;
    this.think(reason);
  }

  async think(reason) {
    const b = this.brain;
    // quiet thoughts use the background lane; anything that happened uses the fast lane,
    // unless today's fast allowance is used up.
    let lane = reason.lane === 'background' ? 'background' : 'fast';
    if (lane === 'fast' && this.budget.left(this.models.fast) < 1) lane = 'background';
    const ask = lane === 'fast' ? this.fast : this.background;
    this.busy = reason; this.controller = new AbortController();
    const text = this.context(reason);
    this.onLog({ t: b.t, kind: 'thinking', text: reason.why, lane });
    let image = null;
    try { image = this.look ? await this.look() : null; } catch { image = null; }
    try {
      const fastLeft = this.budget.left(this.models.fast) / (this.budget.perDay[this.models.fast] ?? Infinity);
      const noBackup = lane === 'background' && fastLeft < 0.5;    // keep the fast lane's allowance for you
      const claw = b.hasClaw;
      const { json, ms, usage, model } = await ask({ system: systemPrompt({ claw }), text, image, schema: planSchema(claw), signal: this.controller.signal, noBackup });
      this.budget.spend(model ?? this.models[lane]);
      this.stats.calls++; this.stats.ms += ms; this.stats.tokens += usage?.total_tokens ?? 0;
      if (lane === 'background') this.stats.background++;
      if (!json) throw new Error('the answer was not a plan');
      this.apply(json, reason);
      this.onLog({ t: b.t, kind: 'answer', text: json.thought ?? '', ms, plan: json, model, lane });
    } catch (e) {
      const aborted = e.name === 'AbortError';
      if (!aborted) this.stats.errors++;
      this.onLog({ t: b.t, kind: aborted ? 'dropped' : 'error', text: e.message, lane });
      if (e.status === 429) this.backoffUntil = b.t + 30;
      if (!aborted && reason.kind === 'heard') {
        // Thinking brain unavailable: fall back to the simple word list so it still responds.
        b.quiet = false; b.think('(my thinking brain is resting)');
        b.hear(reason.words); b.events = b.events.filter((x) => x.kind !== 'heard' || x.text !== reason.words);
        b.quiet = true;
      }
    }
    this.last.any = b.t;
    this.busy = null; this.controller = null;
    if (this.pending) { const p = this.pending; this.pending = null; this.trigger(p); }
  }

  apply(plan, reason) {
    const b = this.brain, t = b.t;
    let changed = false;
    for (const r of Array.isArray(plan.remember) ? plan.remember : []) {
      const word = String(r.word ?? '').toLowerCase().trim();
      if (!word || !r.means) continue;
      this.memory.words[word] = String(r.means);
      this.remember(t, `I made a note: "${word}" = ${r.means}`);
      changed = true;
    }
    if (plan.thought) {
      b.think(String(plan.thought));
      this.memory.diary.push({ at: this.settings.clock().toISOString(), t, thought: String(plan.thought) });
      if (this.memory.diary.length > 200) this.memory.diary.splice(0, this.memory.diary.length - 200);
      changed = true;
    }
    if (plan.say) b.say(String(plan.say));
    for (const m of Array.isArray(plan.messages) ? plan.messages : []) {
      const to = String(m.to ?? '').toLowerCase().trim(), text = String(m.text ?? '').trim();
      if (!to || !text) continue;
      if (!this.friends[to]) { this.remember(t, `I tried to text ${to}, but I don't have a friend by that name`); continue; }
      this.last.friend[to] = t;
      this.remember(t, `I texted ${to}: "${text}"`);
      b.note('sent', text, { to });
      this.onMessage(to, text);
    }
    if (changed) this.onMemory(this.memory);
    let steps = (Array.isArray(plan.do) ? plan.do : []).filter((s) => s && ACTIONS[s.action]).slice(0, 6);
    // A job the person gave it is protected: a bored or idle thought can't replace it.
    const ownIdea = ['quiet', 'want', 'saw', 'robot'].includes(reason.kind);
    if (steps.length && ownIdea && this.planBy === 'you' && (this.step || this.plan.length)) {
      this.remember(t, 'I kept going with what I was asked to do');
      steps = [];
    }
    const check = plan.then === 'check';
    this.chain = reason.kind === 'heard' ? 0 : this.chain + (check ? 1 : 0);
    this.then = check && steps.length && this.chain < 5 ? 'check' : 'done';
    // mind-only steps (timers, guard mode) don't disturb what the body is doing
    if (steps.length && steps.every((s) => MIND_ACTIONS[s.action])) { this.mindSteps(steps); return; }
    // a step that's already running carries on (thinking "keep looking for the keys" shouldn't restart the search)
    const same = (a, c) => a && c && a.action === c.action && this.resolve(a.thing ?? '') === this.resolve(c.thing ?? '');
    if (steps.length && this.step && same(steps[0], this.step.step)) { this.plan = steps.slice(1); return; }
    if (steps.length && !this.step && this.plan.length && same(steps[0], this.plan[0])) { this.plan = steps; return; }
    if (steps.length) {
      // who this job is for: the person (protected), or its own idea; follow-ups keep the owner
      if (!['check', 'failed', 'resume'].includes(reason.kind)) this.planBy = ownIdea || reason.kind === 'felt' ? 'self' : 'you';
      this.plan = steps; this.step = null; this.unfinished = null;
      if (b.state === 'ok') this.next();
    }
  }

  next() {
    const b = this.brain, t = b.t;
    // things the mind does by itself (no moving) happen at once
    const mind = [];
    while (this.plan.length && MIND_ACTIONS[this.plan[0].action]) mind.push(this.plan.shift());
    this.mindSteps(mind);
    if (!this.plan.length) { if (this.then === 'check') { this.then = 'done'; this.trigger({ kind: 'check', why: 'I did that. Decide what next.', priority: 2 }); } return; }
    const step = { ...this.plan.shift() };
    if (step.thing) step.thing = this.resolve(step.thing);
    if (step.action === 'drop' && b.holding) step.thing = b.holding;   // (so it remembers what it put down)
    const tag = ++this.tags;
    const err = b.act(step, tag);
    if (err) {
      this.remember(t, `I couldn't ${describe(step)}: ${err}`);
      this.plan = [];
      return;
    }
    this.step = { tag, step };
  }

  mindSteps(steps) {
    const b = this.brain, t = b.t;
    for (const s of steps) {
      if (s.action === 'guard_on') {
        b.guard = true; this.remember(t, 'I started guard mode');
        if (b.task && b.state === 'ok') { b.setTask(b.settle()); this.step = null; }   // guarding means staying put
      }
      if (s.action === 'guard_off') { b.guard = false; this.remember(t, 'I stopped guard mode'); }
      if (s.action === 'set_timer') {
        const secs = Math.max(1, Number(s.seconds) || 60), about = String(s.about || 'a timer');
        this.timers.push({ at: t + secs, about, set: t });
        this.remember(t, `I set a timer for ${secs} s: ${about}`);
      }
      b.note('mode', s.action);
    }
  }

  // Turn whatever the model called a thing into a name the body knows ("my keys" -> "keys").
  resolve(thing) {
    const b = this.brain;
    const t = String(thing).toLowerCase().trim().replace(/^(the|a|an|my|your) /, '');
    // lower-case name -> the name the body uses (robot names have capitals; longest names first)
    const names = [...(b.s?.seen ?? []).map((o) => o.name), ...Object.keys(b.memory), ...Object.keys(LABELS)];
    const known = new Map(names.sort((x, y) => y.length - x.length).map((n) => [n.toLowerCase(), n]));
    if (known.has(t)) return known.get(t);
    if (PEOPLE.includes(t)) return 'you';
    const means = this.memory.words[t];
    for (const text of [means, t]) {
      if (!text) continue;
      for (const [k, real] of known) if (new RegExp(`\\b${k}`).test(text.toLowerCase())) return real;
      for (const [k, label] of Object.entries(LABELS)) if (label.split(' ').some((w) => w.length > 3 && text.toLowerCase().includes(w) && w !== 'from')) return k;
    }
    return t;
  }

  label(name, kind) {
    if (kind === 'robot') return `another little robot like you, named ${name}`;
    return this.settings.labels?.[name] ?? LABELS[name] ?? `a ${name}`;
  }

  // The message the model reads: everything it needs, every time (the model itself remembers nothing).
  context(reason) {
    const b = this.brain, s = b.s, t = b.t, f = b.feel;
    const L = [];
    const clock = this.settings.clock();
    if (this.settings.name) L.push(`My name: ${this.settings.name}.`);
    L.push(`Time: ${clock.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}, ${clock.toLocaleDateString('en-US', { weekday: 'long' })}.`);
    const body = { ok: 'standing on my feet', lifted: 'being held up in the air by someone',
      falling: 'falling!', fallen: 'lying on the floor, I fell over and can\'t get up alone' }[b.state];
    L.push(`My body: ${body}. Doing now: ${b.doing}.${b.guard ? ' Guard mode is ON.' : ''}${b.holding ? ` My claw is holding the ${b.holding}.` : ''}`);
    if (this.step) L.push(`My current steps: ${[this.step.step, ...this.plan].map(describe).join(', then ')}.`);
    if (this.unfinished) L.push(`Unfinished: I was trying to ${this.unfinished}.`);
    if (this.timers.length) L.push(`My timers: ${this.timers.map((x) => `"${x.about}" goes off in ${Math.round(x.at - t)} s`).join('; ')}.`);
    L.push(`Feelings: energy ${Math.round(f.energy * 100)}%, bored: ${level(f.bored)}, lonely: ${level(f.lonely)}, startled: ${level(f.startled)}.`);
    const seen = s?.seen ?? [];
    L.push('Things I can see right now (the picture is from my eye camera, low down near the floor):');
    if (seen.length) for (const o of seen) L.push(`- ${o.name} (${this.label(o.name, o.kind)}): ${where(o)}`);
    else L.push('- nothing I recognize');
    const out = Object.entries(b.memory).filter(([n]) => !seen.some((o) => o.name === n));
    if (out.length) {
      L.push("Things I remember but can't see now:");
      for (const [n, m] of out) {
        const near = m.dist < 0.25 && t - m.seen < 20;
        L.push(`- ${n} (${this.label(n, m.kind)}): ${near ? 'right by my feet, too low for my camera' : `last seen ${ago(t - m.seen)}, ${Math.round(m.dist * 100)} cm from me then`}`);
      }
    }
    const friends = Object.entries(this.friends);
    if (friends.length) L.push(`Friends I can text: ${friends.map(([n, d]) => `${n} (${d})`).join('; ')}.`);
    const words = Object.entries(this.memory.words);
    if (words.length) { L.push('Things I know:'); for (const [w, m] of words.slice(-20)) L.push(`- ${w}: ${m}`); }
    const recent = this.happened.filter((h) => t - h.t < 180).slice(-14);
    if (recent.length) {
      L.push('What happened recently (oldest first):');
      for (const h of recent) L.push(`- ${ago(t - h.t)}: ${h.text}`);
    }
    const thoughts = this.memory.diary.slice(-5);
    if (thoughts.length) {
      L.push('My most recent thoughts (oldest first):');
      for (const d of thoughts) L.push(`- ${ago(Math.max(0, (clock - new Date(d.at)) / 1000))}: ${d.thought}`);
    }
    L.push(`Why I'm thinking now: ${reason.why}`);
    return L.join('\n');
  }
}
