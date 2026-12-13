// The simulated body: turns MuJoCo physics into the senses a real robot would have,
// and lets you poke it, pick it up and roll things at it.
import { HZ, REST, SERVOS } from './brain.js';

const PROPS = ['ball', 'cup', 'block', 'keys'];

// Adds the optional claw (the text of sim/claw.xml) to the robot model text.
export function withClaw(xml, claw) {
  const section = (name, next) => {
    const a = claw.indexOf('\n', claw.indexOf(`<!-- ${name}`)) + 1;
    return claw.slice(a, next ? claw.indexOf(`<!-- ${next}`) : claw.length);
  };
  const put = (text, before, what) => {
    const i = text.indexOf(before);
    if (i < 0) throw new Error(`robot.xml has no "${before.trim()}"`);
    return text.slice(0, i) + what + text.slice(i);
  };
  let out = put(xml, '      <!-- LEFT ARM', section('BODY', 'ACTUATOR'));
  out = put(out, '  </actuator>', section('ACTUATOR', 'EQUALITY'));
  return put(out, '  <actuator>', section('EQUALITY'));
}
const STAND_Z = 0.12;

export class SimBody {
  constructor(mujoco, xml) {
    this.mj = mujoco;
    this.model = mujoco.MjModel.from_xml_string(xml);
    this.data = new mujoco.MjData(this.model);
    const m = this.model, T = mujoco.mjtObj;
    const id = (type, name) => {
      const i = mujoco.mj_name2id(m, T[type].value, name);
      if (i < 0) throw new Error(`robot.xml has no ${type} named ${name}`);
      return i;
    };
    this.ids = {
      torso: id('mjOBJ_BODY', 'torso'),
      root: id('mjOBJ_JOINT', 'root'),
      eye: id('mjOBJ_CAMERA', 'eye'),
      act: SERVOS.map((n) => id('mjOBJ_ACTUATOR', n)),
      jnt: SERVOS.map((n) => id('mjOBJ_JOINT', n)),
      sens: Object.fromEntries(['imu_gyro', 'imu_acc', 'foot_l', 'foot_r'].map((n) => [n, id('mjOBJ_SENSOR', n)])),
      props: Object.fromEntries(PROPS.map((n) => [n, id('mjOBJ_BODY', n)])),
    };
    // the claw add-on, if this model has it
    const clawAct = mujoco.mj_name2id(m, T.mjOBJ_ACTUATOR.value, 'claw');
    this.ids.claw = clawAct >= 0 ? { act: clawAct, jnt: id('mjOBJ_JOINT', 'claw_l') } : null;
    this.ids.propJoint = Object.fromEntries(PROPS.map((n) => {
      const b = this.ids.props[n];
      for (let j = 0; j < m.njnt; j++) if (m.jnt_bodyid[j] === b) return [n, j];
      throw new Error(`prop ${n} has no free joint`);
    }));
    this.substeps = Math.round(1 / (HZ * m.opt.timestep));
    this.mass = m.body_subtreemass[this.ids.torso];
    this.viewer = null;   // where "you" are (the camera), so the robot can see you
    this.reset();
  }

  get time() { return this.data.time; }

  reset() {
    const { mj, model: m, data: d } = this;
    mj.mj_resetData(m, d);
    const qpos = d.qpos;
    SERVOS.forEach((n, i) => { qpos[m.jnt_qposadr[this.ids.jnt[i]]] = REST[n]; });
    this.setTargets(REST);
    mj.mj_forward(m, d);
    this.battery = 1;
    this.hold = null;
    this.push = null;
  }

  setTargets(t) {
    const ctrl = this.data.ctrl, range = this.model.actuator_ctrlrange;
    SERVOS.forEach((n, i) => {
      const a = this.ids.act[i];
      ctrl[a] = Math.min(range[2 * a + 1], Math.max(range[2 * a], t[n]));
    });
    const c = this.ids.claw;
    if (c && t.claw != null) ctrl[c.act] = Math.min(range[2 * c.act + 1], Math.max(range[2 * c.act], t.claw));
  }

  // One control period (20 ms) of physics.
  step() {
    const { mj, model: m, data: d } = this;
    for (let k = 0; k < this.substeps; k++) {
      this.applyHands();
      mj.mj_step(m, d);
    }
    // Battery: a little always, more the harder the servos work (sped up for the simulator).
    const f = d.actuator_force;
    let effort = 0;
    for (const a of this.ids.act) effort += Math.abs(f[a]);
    this.battery = Math.max(0, this.battery - (1 / 1500 + 0.02 * Math.min(effort, 0.3)) / HZ);
  }

  // What the robot can feel and see. Same shape the real robot's sensors will produce.
  senses() {
    const { model: m, data: d } = this;
    const R = this.rot(this.ids.torso);
    const p = this.pos(this.ids.torso);
    const heading = Math.atan2(R[3], R[0]);
    const sd = d.sensordata, adr = m.sensor_adr, S = this.ids.sens;
    const v3 = (i) => [sd[adr[i]], sd[adr[i] + 1], sd[adr[i] + 2]];
    return {
      t: d.time,
      up: R[8],                                   // 1 = upright (tilt sensor)
      heading,                                    // which way the body faces (gyro)
      gyro: v3(S.imu_gyro), accel: v3(S.imu_acc), // tilt sensor
      feet: { l: sd[adr[S.foot_l]], r: sd[adr[S.foot_r]] }, // foot switches (newtons)
      battery: this.battery,
      // claw opening, read from a wire soldered to the claw servo's position sensor (a common $0 hack)
      claw: this.ids.claw ? d.qpos[m.jnt_qposadr[this.ids.claw.jnt]] : undefined,
      seen: this.look(p, heading),
    };
  }

  // Stand-in for camera vision: reports things inside the webcam's view. On the real robot a
  // vision model does this from camera pixels.
  look(torsoPos, heading) {
    const d = this.data;
    const cp = [d.cam_xpos[3 * this.ids.eye], d.cam_xpos[3 * this.ids.eye + 1], d.cam_xpos[3 * this.ids.eye + 2]];
    const M = Array.from(d.cam_xmat.subarray(9 * this.ids.eye, 9 * this.ids.eye + 9));
    const right = [M[0], M[3], M[6]], up = [M[1], M[4], M[7]], fwd = [-M[2], -M[5], -M[8]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const things = PROPS.map((n) => ({ name: n, pos: this.pos(this.ids.props[n]), speed: this.propSpeed(n) }));
    if (this.viewer) things.push({ name: 'you', pos: this.viewer, speed: 0 });
    const seen = [];
    for (const o of things) {
      const v = [o.pos[0] - cp[0], o.pos[1] - cp[1], o.pos[2] - cp[2]];
      const z = dot(v, fwd);
      if (z <= 0.02 || Math.hypot(...v) > 2.5) continue;
      const h = Math.atan2(dot(v, right), z), vert = Math.atan2(dot(v, up), z);
      if (Math.abs(h) > 0.65 || Math.abs(vert) > 0.52) continue;
      const dx = o.pos[0] - torsoPos[0], dy = o.pos[1] - torsoPos[1];
      const bearing = Math.atan2(Math.sin(Math.atan2(dy, dx) - heading), Math.cos(Math.atan2(dy, dx) - heading));
      seen.push({ name: o.name, bearing, dist: Math.hypot(dx, dy),
        elevation: Math.atan2(o.pos[2] - cp[2], Math.hypot(o.pos[0] - cp[0], o.pos[1] - cp[1])),
        moving: o.speed > 0.05, speed: o.speed });
    }
    return seen;
  }

  pos(body) { const x = this.data.xpos; return [x[3 * body], x[3 * body + 1], x[3 * body + 2]]; }
  rot(body) { return Array.from(this.data.xmat.subarray(9 * body, 9 * body + 9)); }
  propSpeed(n) {
    const a = this.model.jnt_dofadr[this.ids.propJoint[n]], v = this.data.qvel;
    return Math.hypot(v[a], v[a + 1], v[a + 2]);
  }

  // ---- things you can do to it ------------------------------------------------------------------
  // Shove the robot at a point with a horizontal direction [x, y] (about 0.15 N*s).
  poke(point, dir, strength = 1) {
    const n = Math.hypot(dir[0], dir[1]) || 1;
    this.push = { left: 0.06, force: [2.6 * strength * dir[0] / n, 2.6 * strength * dir[1] / n, 0], point };
  }

  flick(name, dir, speed = 0.5) {
    const a = this.model.jnt_dofadr[this.ids.propJoint[name]], v = this.data.qvel;
    const n = Math.hypot(dir[0], dir[1]) || 1;
    v[a] = speed * dir[0] / n; v[a + 1] = speed * dir[1] / n; v[a + 2] = 0.3 * speed;
  }

  rollBall() {
    const p = this.pos(this.ids.torso), R = this.rot(this.ids.torso);
    const heading = Math.atan2(R[3], R[0]) + (Math.random() - 0.5) * 0.9;  // mostly in front, where it can see
    const q = this.model.jnt_qposadr[this.ids.propJoint.ball], a = this.model.jnt_dofadr[this.ids.propJoint.ball];
    const start = [p[0] + 0.5 * Math.cos(heading), p[1] + 0.5 * Math.sin(heading)];
    const qpos = this.data.qpos, qvel = this.data.qvel;
    qpos.set([start[0], start[1], 0.026, 1, 0, 0, 0], q);
    const dx = p[0] - start[0], dy = p[1] - start[1], n = Math.hypot(dx, dy);
    qvel.set([0.4 * dx / n, 0.4 * dy / n, 0, 0, 0, 0], a);   // (the ball slows down as it rolls)
    this.mj.mj_forward(this.model, this.data);
  }

  // Put a thing somewhere on the floor (for tests).
  place(name, x, y) {
    const q = this.model.jnt_qposadr[this.ids.propJoint[name]], a = this.model.jnt_dofadr[this.ids.propJoint[name]];
    const qpos = this.data.qpos, qvel = this.data.qvel;
    qpos[q] = x; qpos[q + 1] = y;
    qpos.set([1, 0, 0, 0], q + 3);
    for (let i = 0; i < 6; i++) qvel[a + i] = 0;
    this.mj.mj_forward(this.model, this.data);
  }

  pickUp() { const p = this.pos(this.ids.torso); this.hold = { x: p[0], y: p[1], z: STAND_Z + 0.1, release: false }; }
  putDown() { if (this.hold) Object.assign(this.hold, { z: STAND_Z - 0.004, release: true, since: this.data.time }); }
  get held() { return !!this.hold; }

  standUp() {
    const { model: m, data: d } = this;
    const p = this.pos(this.ids.torso), R = this.rot(this.ids.torso);
    const yaw = Math.atan2(R[3], R[0]);
    const q = m.jnt_qposadr[this.ids.root], a = m.jnt_dofadr[this.ids.root];
    d.qpos.set([p[0], p[1], STAND_Z + 0.002, Math.cos(yaw / 2), 0, 0, Math.sin(yaw / 2)], q);
    for (let i = 0; i < 6; i++) d.qvel[a + i] = 0;
    SERVOS.forEach((n, i) => {
      const j = this.ids.jnt[i];
      d.qpos[m.jnt_qposadr[j]] = REST[n]; d.qvel[m.jnt_dofadr[j]] = 0;
    });
    this.hold = null;
    this.mj.mj_forward(m, d);
  }

  // Forces from your "hand": a held robot, or a poke in progress.
  applyHands() {
    const d = this.data, t = this.ids.torso, f = d.xfrc_applied;
    for (let i = 0; i < 6; i++) f[6 * t + i] = 0;
    if (this.push) {
      const c = [d.xipos[3 * t], d.xipos[3 * t + 1], d.xipos[3 * t + 2]];
      const r = [this.push.point[0] - c[0], this.push.point[1] - c[1], this.push.point[2] - c[2]], F = this.push.force;
      f.set([F[0], F[1], F[2], r[1] * F[2] - r[2] * F[1], r[2] * F[0] - r[0] * F[2], r[0] * F[1] - r[1] * F[0]], 6 * t);
      if ((this.push.left -= this.model.opt.timestep) <= 0) this.push = null;
    }
    if (this.hold) {
      const h = this.hold, p = this.pos(t), R = this.rot(t);
      const a = this.model.jnt_dofadr[this.ids.root], v = d.qvel;
      const w = [R[0] * v[a + 3] + R[1] * v[a + 4] + R[2] * v[a + 5],
        R[3] * v[a + 3] + R[4] * v[a + 4] + R[5] * v[a + 5],
        R[6] * v[a + 3] + R[7] * v[a + 4] + R[8] * v[a + 5]];
      const k = 90, c = 7, kr = 0.12, cr = 0.012;
      const upv = [R[2], R[5], R[8]];             // torso's up axis; torque turns it back to vertical
      f[6 * t] += k * (h.x - p[0]) - c * v[a];
      f[6 * t + 1] += k * (h.y - p[1]) - c * v[a + 1];
      f[6 * t + 2] += k * (h.z - p[2]) - c * v[a + 2] + this.mass * 9.81;
      f[6 * t + 3] += kr * upv[1] - cr * w[0];
      f[6 * t + 4] += -kr * upv[0] - cr * w[1];
      f[6 * t + 5] += -cr * w[2];
      if (h.release) {
        const sd = d.sensordata, adr = this.model.sensor_adr, S = this.ids.sens;
        const touching = sd[adr[S.foot_l]] + sd[adr[S.foot_r]] > 0.2 && p[2] < STAND_Z + 0.006;
        if (touching || d.time - h.since > 2.5) this.hold = null;
      }
    }
  }
}
