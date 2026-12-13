// Builds the simulated room as MuJoCo model text: one or more robots, and extra things to play with.
//
// robot.xml describes one robot (and the room). For more robots, the robot's part of the file is
// copied with every part name prefixed ("r1_torso", "r1_hip_l", ...) and its own colour. Extra
// things wait in a pile far away until you add them to the room (MuJoCo can't add bodies while
// running, so they're made up front and moved in when wanted).
import { withClaw } from './simbody.js';

export const ROBOT_NAMES = ['Robo', 'Bolt', 'Pip', 'Sprocket'];
const COLORS = ['0.15 0.45 0.85 1', '0.95 0.5 0.12 1', '0.2 0.65 0.35 1', '0.6 0.3 0.8 1'];

// The things already in robot.xml, by the names the robot uses for them.
export const BASE_PROPS = [
  { body: 'ball', name: 'ball', label: 'a small red ball' },
  { body: 'cup', name: 'cup', label: 'a yellow cup' },
  { body: 'block', name: 'block', label: 'a green block' },
  { body: 'keys', name: 'keys', label: 'a set of keys with a blue key fob' },
];
// Things you can add to the room.
const ball = (rgba) => `<geom type="sphere" size="0.025" mass="0.01" rgba="${rgba}" condim="6" friction="0.8 0.005 0.0003"/>`;
const block = (rgba) => `<geom type="box" size="0.02 0.02 0.02" mass="0.02" rgba="${rgba}"/>`;
export const EXTRAS = [
  { body: 'x_ball1', name: 'blue ball', kind: 'ball', z: 0.025, xml: ball('0.2 0.45 0.9 1') },
  { body: 'x_ball2', name: 'green ball', kind: 'ball', z: 0.025, xml: ball('0.25 0.75 0.3 1') },
  { body: 'x_ball3', name: 'purple ball', kind: 'ball', z: 0.025, xml: ball('0.6 0.3 0.8 1') },
  { body: 'x_block1', name: 'red block', kind: 'block', z: 0.02, xml: block('0.85 0.2 0.2 1') },
  { body: 'x_block2', name: 'blue block', kind: 'block', z: 0.02, xml: block('0.2 0.4 0.85 1') },
  { body: 'x_block3', name: 'yellow block', kind: 'block', z: 0.02, xml: block('0.95 0.8 0.15 1') },
  { body: 'x_cup1', name: 'blue cup', kind: 'cup', z: 0.03, xml: '<geom type="cylinder" size="0.025 0.03" mass="0.015" rgba="0.3 0.5 0.9 1"/>' },
  { body: 'x_cookie', name: 'cookie', kind: 'cookie', z: 0.005, label: 'a round cookie',
    xml: '<geom type="cylinder" size="0.022 0.005" mass="0.008" rgba="0.78 0.55 0.3 1"/><geom class="visual" type="sphere" size="0.004" pos="0.008 0.005 0.004" rgba="0.3 0.18 0.1 1"/><geom class="visual" type="sphere" size="0.004" pos="-0.007 -0.006 0.004" rgba="0.3 0.18 0.1 1"/>' },
  { body: 'x_book', name: 'book', kind: 'book', z: 0.008, label: 'a small book',
    xml: '<geom type="box" size="0.065 0.045 0.008" mass="0.08" rgba="0.75 0.2 0.25 1"/><geom class="visual" type="box" size="0.062 0.043 0.0065" pos="0.004 0 0" rgba="0.97 0.95 0.9 1"/>' },
  { body: 'x_car', name: 'toy car', kind: 'car', z: 0.012, label: 'a little toy car',
    xml: '<geom type="box" size="0.035 0.017 0.008" pos="0 0 0.004" mass="0.03" rgba="0.9 0.15 0.15 1"/><geom class="visual" type="box" size="0.016 0.014 0.007" pos="-0.004 0 0.017" rgba="0.6 0.8 0.95 1"/>' +
      ['0.022 0.018', '0.022 -0.018', '-0.022 0.018', '-0.022 -0.018'].map((p) => `<geom class="visual" type="cylinder" size="0.008 0.003" pos="${p} -0.004" euler="1.5708 0 0" rgba="0.1 0.1 0.1 1"/>`).join('') },
];
// where unused extras wait: far away, past the fog and out of every robot's sight
const PARK = (i) => [12 + (i % 4) * 0.3, 12 + Math.floor(i / 4) * 0.3];

// Robot i's name prefix in the model ('' for the first, so single-robot code keeps working).
export const prefixOf = (i) => (i === 0 ? '' : `r${i}_`);

function matchingEnd(text, start, open = '<body', close = '</body>') {
  let depth = 0, i = start;
  for (;;) {
    const o = text.indexOf(open, i), c = text.indexOf(close, i);
    if (c < 0) throw new Error('unbalanced model text');
    if (o >= 0 && o < c) { depth++; i = o + open.length; continue; }
    depth--; i = c + close.length;
    if (depth === 0) return i;
  }
}
const inside = (text, tag) => {
  const out = [];
  let i = 0;
  while ((i = text.indexOf(`<${tag}>`, i)) >= 0) { const j = text.indexOf(`</${tag}>`, i); out.push(text.slice(i + tag.length + 2, j)); i = j; }
  return out.join('\n');
};
// Prefix every reference to a part name (but not shared things like materials).
const rename = (text, p) => text.replace(/\b(name|joint|site|body1|body2|joint1|joint2|objname)="([^"]+)"/g, (_, a, v) => `${a}="${p}${v}"`);

// robots: [{ name, x, y, yaw }]. Returns { xml, robots: [{ name, prefix, color }], props: [...] }.
export function buildWorld(base, { robots = [{ name: ROBOT_NAMES[0] }], claw = null, extras = true } = {}) {
  let xml = claw ? withClaw(base, claw) : base;
  const t0 = xml.indexOf('<body name="torso"');
  const start = xml.lastIndexOf('\n', t0) + 1, end = matchingEnd(xml, t0);
  const torso = xml.slice(start, end);
  const parts = { contact: inside(xml, 'contact'), actuator: inside(xml, 'actuator'), sensor: inside(xml, 'sensor'), equality: inside(xml, 'equality') };
  const placed = (text, r, i) => {
    const yaw = r.yaw ?? 0;
    return text.replace(/<body name="([^"]*torso)" pos="[^"]*"/, `<body name="$1" pos="${r.x ?? 0} ${r.y ?? 0} 0.12" quat="${Math.cos(yaw / 2)} 0 0 ${Math.sin(yaw / 2)}"`)
      .replace(/material="accent"/g, i === 0 ? 'material="accent"' : `material="accent_${i}"`);
  };
  xml = xml.slice(0, start) + placed(torso, robots[0], 0) + xml.slice(end);
  const add = { worldbody: '', contact: '', actuator: '', sensor: '', equality: '', asset: '' };
  robots.forEach((r, i) => {
    if (i === 0) return;
    const p = prefixOf(i);
    add.worldbody += placed(rename(torso, p), r, i);
    add.asset += `    <material name="accent_${i}" rgba="${COLORS[i % COLORS.length]}"/>\n`;
    for (const k of ['contact', 'actuator', 'sensor', 'equality']) add[k] += rename(parts[k], p);
  });
  const props = BASE_PROPS.map((x) => ({ ...x }));
  if (extras) {
    EXTRAS.forEach((x, i) => {
      const [px, py] = PARK(i);
      add.worldbody += `    <body name="${x.body}" pos="${px} ${py} ${x.z}">\n      <freejoint/>\n      ${x.xml}\n    </body>\n`;
      props.push({ body: x.body, name: x.name, kind: x.kind, label: x.label ?? `a ${x.name}`, extra: true, park: [px, py] });
    });
  }
  const put = (tag, what) => {
    if (!what.trim()) return;
    const i = xml.indexOf(`</${tag}>`);
    if (i >= 0) xml = xml.slice(0, i) + what + xml.slice(i);
    else xml = xml.replace('</mujoco>', `  <${tag}>\n${what}  </${tag}>\n</mujoco>`);
  };
  for (const k of ['asset', 'worldbody', 'contact', 'actuator', 'sensor', 'equality']) put(k, add[k]);
  return {
    xml,
    robots: robots.map((r, i) => ({ name: r.name ?? ROBOT_NAMES[i], prefix: prefixOf(i), color: COLORS[i % COLORS.length] })),
    props,
  };
}
