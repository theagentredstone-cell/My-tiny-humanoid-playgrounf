// A room: the physics world, every robot's body brain (and thinking brain, if it has one),
// and who hears whom. Robots hear each other within earshot; you can talk to one or to all.
import { Brain } from './brain.js';

export class Room {
  constructor(world, dials) {
    this.world = world;
    this.bots = world.bodies.map((body) => ({ name: body.name, body, brain: new Brain(dials), thinker: null }));
    // the names its vision can recognise: every thing in the room, and the other robots
    const vocab = [...world.props.map((p) => p.name), ...world.bodies.map((b) => b.name)];
    for (const b of this.bots) b.brain.vocab = vocab.filter((n) => n !== b.name);
    this.earshot = 1.5;          // metres
  }

  bot(name) { return this.bots.find((b) => b.name.toLowerCase() === String(name).toLowerCase()); }

  // One control tick (20 ms) for everyone. onEvent(bot, event) sees each body-brain event first.
  tick(onEvent) {
    for (const b of this.bots) b.body.setTargets(b.brain.tick(b.body.senses()));
    // note who said what before the thinking brains read (and clear) the events
    const spoken = [];
    for (const b of this.bots) {
      for (const e of b.brain.events) { if (e.kind === 'said') spoken.push([b, e.text]); onEvent?.(b, e); }
    }
    // the thinking brain reads and clears its body's events; without one, clear them here
    for (const b of this.bots) { if (b.thinker) b.thinker.tick(); else b.brain.events.length = 0; }
    this.world.step();
    for (const [from, text] of spoken) this.carry(from, text);
  }

  // A robot's words reach the other robots nearby.
  carry(from, text) {
    const p = from.body.pos(from.body.ids.torso);
    for (const b of this.bots) {
      if (b === from) continue;
      const q = b.body.pos(b.body.ids.torso);
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= this.earshot) (b.thinker ?? b.brain).hearRobot(from.name, text);
    }
  }

  // You said something: to one robot (by name, or starting with its name: "Bolt, dance!"), or to all.
  say(text, to = null) {
    if (!to && this.bots.length > 1) {
      const first = this.bots.find((b) => new RegExp(`^\\s*(hey\\s+)?${b.name}\\b`, 'i').test(text));
      if (first) to = first.name;
    }
    const targets = to ? [this.bot(to)].filter(Boolean) : this.bots;
    for (const b of targets) (b.thinker ? b.thinker.hear(text) : b.brain.hear(text));
  }

  reset() { this.world.reset(); for (const b of this.bots) b.brain.reset(); }
}
