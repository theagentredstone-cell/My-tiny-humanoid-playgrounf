// Playground page: runs the physics, the robots' brains, the 3D view and the buttons.
import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import loadMujoco from './vendor/mujoco.js';
import { HZ } from './brain.js';
import { SimWorld } from './simbody.js';
import { buildWorld, ROBOT_NAMES } from './world.js';
import { Room } from './room.js';
import { Thinker, Budget } from './thinker.js';
import { makeAsk, GEMINI_URL } from './llm.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: not saved */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* nothing saved */ } },
};
const ui = { selected: 0 };
// where the robots start, facing each other a little
const SPOTS = [[0, 0, 0], [0.45, -0.05, Math.PI], [0.22, 0.42, -Math.PI / 2]];
const VOICES = [1.6, 1.15, 1.95];   // each robot gets its own pitch

async function fetchFirst(paths, as) {
  for (const p of paths) {
    try { const r = await fetch(p); if (r.ok) return as === 'json' ? r.json() : r.text(); } catch { /* try next */ }
  }
  throw new Error(`Could not load ${paths[0]}`);
}

async function fetchBytes(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok || !res.body) return new Uint8Array(await res.arrayBuffer());
  const total = +res.headers.get('Content-Length') || 0;
  const reader = res.body.getReader();
  const parts = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length; onProgress(got, total);
  }
  const out = new Uint8Array(got); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function start() {
  const wasmBinary = await fetchBytes('./vendor/mujoco.wasm', (got, total) => {
    $('progress').textContent = `${(got / 1e6).toFixed(1)}${total ? ` of ${(total / 1e6).toFixed(1)}` : ''} MB`;
  });
  const mujoco = await loadMujoco({ wasmBinary });
  const claw = store.get('robot-claw') === true;
  const count = Math.min(3, Math.max(1, Number(store.get('robot-count')) || 1));
  const [xml, dials, clawXml] = await Promise.all([
    fetchFirst(['./robot.xml', '../sim/robot.xml']),
    fetchFirst(['./walk_dials.json', '../sim/walk_dials.json'], 'json'),
    claw ? fetchFirst(['./claw.xml', '../sim/claw.xml']) : null,
  ]);
  const built = buildWorld(xml, {
    robots: ROBOT_NAMES.slice(0, count).map((name, i) => ({ name, x: SPOTS[i][0], y: SPOTS[i][1], yaw: SPOTS[i][2] })),
    claw: claw ? clawXml : null,
  });
  const world = new SimWorld(mujoco, built.xml, built);
  const room = new Room(world, dials.dials);
  $('clawOpt').checked = claw;
  $('robots').value = String(count);
  const view = makeView(world, room);
  const mind = makeMind(room, view);
  wireControls(world, room, mind);
  $('loading').remove();

  let last = performance.now(), acc = 0;
  const tick = 1 / HZ;
  const frame = (now) => {
    acc += Math.min(0.1, (now - last) / 1000); last = now;
    let n = 0;
    world.viewer = view.camera.position.toArray();
    while (acc >= tick && n < 6) { room.tick(); acc -= tick; n++; }
    if (n === 6) acc = 0;   // slow device: run slower than real time instead of falling behind
    view.draw();
    showMind(room, mind, view);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ---- 3D view ------------------------------------------------------------------------------------
function makeView(world, room) {
  const { model: m, data: d } = world;
  THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;   // shadows once per frame, not again for the webcam view
  stage.prepend(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xcfe0f2);
  scene.fog = new THREE.Fog(0xcfe0f2, 2.5, 7);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 30);
  camera.position.set(0.55, -0.42, 0.3);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, 0, 0.1);
  Object.assign(controls, { enableDamping: true, minDistance: 0.18, maxDistance: 2.5, maxPolarAngle: Math.PI * 0.49, enablePan: false });

  scene.add(new THREE.HemisphereLight(0xffffff, 0xb8a98f, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -0.8, right: 0.8, top: 0.8, bottom: -0.8, near: 0.1, far: 4 });
  scene.add(sun, sun.target);

  // floor: 10 cm checker tiles
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const g2 = c.getContext('2d');
  g2.fillStyle = '#d6cebf'; g2.fillRect(0, 0, 128, 128);
  g2.fillStyle = '#cbc2b1'; g2.fillRect(0, 0, 64, 64); g2.fillRect(64, 64, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping; tex.repeat.set(40, 40); tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95 }));
  floor.receiveShadow = true;
  scene.add(floor);

  // one mesh per MuJoCo geom
  const meshes = [];
  for (let g = 0; g < m.ngeom; g++) {
    const type = m.geom_type[g];
    if (type === 0) continue;   // the floor plane, drawn above
    const s = [m.geom_size[3 * g], m.geom_size[3 * g + 1], m.geom_size[3 * g + 2]];
    const mat = m.geom_matid[g];
    const rgba = mat >= 0 ? m.mat_rgba.subarray(4 * mat, 4 * mat + 4) : m.geom_rgba.subarray(4 * g, 4 * g + 4);
    if (rgba[3] < 0.01) continue;
    let geo;
    if (type === 2) geo = new THREE.SphereGeometry(s[0], 24, 16);
    else if (type === 3) geo = new THREE.CapsuleGeometry(s[0], 2 * s[1], 8, 16).rotateX(Math.PI / 2);
    else if (type === 4) geo = new THREE.SphereGeometry(1, 24, 16).scale(s[0], s[1], s[2]);
    else if (type === 5) geo = new THREE.CylinderGeometry(s[0], s[0], 2 * s[1], 24).rotateX(Math.PI / 2);
    else if (type === 6) geo = new THREE.BoxGeometry(2 * s[0], 2 * s[1], 2 * s[2]);
    else continue;
    const color = new THREE.Color().setRGB(rgba[0], rgba[1], rgba[2], THREE.SRGBColorSpace);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.05 }));
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.userData = { geom: g, body: m.geom_bodyid[g], root: m.body_rootid[m.geom_bodyid[g]] };
    scene.add(mesh); meshes.push(mesh);
  }

  const eyeCam = new THREE.PerspectiveCamera(60, 4 / 3, 0.005, 20);
  eyeCam.matrixAutoUpdate = false;
  const inset = { w: 0, h: 0 };
  const placeEye = (bot) => {
    const e = bot.body.ids.eye, cp = d.cam_xpos, cm = d.cam_xmat.subarray(9 * e, 9 * e + 9);
    eyeCam.matrix.set(cm[0], cm[1], cm[2], cp[3 * e], cm[3], cm[4], cm[5], cp[3 * e + 1], cm[6], cm[7], cm[8], cp[3 * e + 2], 0, 0, 0, 1);
    eyeCam.matrixWorldNeedsUpdate = true;
  };

  const resize = () => {
    const w = stage.clientWidth, h = stage.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    inset.w = Math.round(Math.min(w * 0.32, 230)); inset.h = Math.round(inset.w * 0.75);
    $('eyeLabel').style.bottom = `${inset.h + 16}px`;
  };
  new ResizeObserver(resize).observe(stage);
  resize();

  // ---- your hand: tap to poke or flick, press and drag to carry ----
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), ground = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0), hit3 = new THREE.Vector3();
  const drag = { down: null, active: false, target: null };

  const follow = new THREE.Vector3();
  const draw = () => {
    const xp = d.geom_xpos, xm = d.geom_xmat;
    for (const mesh of meshes) {
      const g = mesh.userData.geom, R = xm.subarray(9 * g, 9 * g + 9);
      mesh.matrix.set(R[0], R[1], R[2], xp[3 * g], R[3], R[4], R[5], xp[3 * g + 1], R[6], R[7], R[8], xp[3 * g + 2], 0, 0, 0, 1);
      mesh.matrixWorldNeedsUpdate = true;
    }
    // the camera follows the robot you're watching (not while you're dragging something)
    const bot = room.bots[ui.selected], p = bot.body.pos(bot.body.ids.torso);
    if (!drag.active) {
      follow.set(p[0], p[1], 0.09);
      const delta = follow.clone().sub(controls.target).multiplyScalar(0.08);
      controls.target.add(delta); camera.position.add(delta);
    }
    controls.update();
    sun.position.set(p[0] + 0.6, p[1] - 0.4, 1.4); sun.target.position.set(p[0], p[1], 0);

    const W = renderer.domElement.width / renderer.getPixelRatio(), H = renderer.domElement.height / renderer.getPixelRatio();
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, W, H);
    renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, camera);
    // what the watched robot's webcam sees
    placeEye(bot);
    const x = W - inset.w - 10, y = 10;
    renderer.setScissorTest(true);
    renderer.setScissor(x - 3, y - 3, inset.w + 6, inset.h + 6); renderer.setClearColor(0xffffff); renderer.clear();
    renderer.setViewport(x, y, inset.w, inset.h); renderer.setScissor(x, y, inset.w, inset.h);
    renderer.render(scene, eyeCam);
    renderer.setScissorTest(false);
  };

  // screen position of a point in the room (for speech bubbles); null if behind the camera
  const v = new THREE.Vector3();
  const project = (p) => {
    v.set(p[0], p[1], p[2]).project(camera);
    if (v.z > 1) return null;
    return [(v.x + 1) / 2 * stage.clientWidth, (1 - v.y) / 2 * stage.clientHeight];
  };

  const aim = (e) => {
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
  };
  const whatIsHit = () => {
    const hit = ray.intersectObjects(meshes, false)[0];
    if (!hit) return null;
    const { root } = hit.object.userData;
    const bot = room.bots.find((b) => b.body.ids.torso === root);
    if (bot) return { bot, point: hit.point };
    const prop = world.props.find((p) => p.id === root);
    return prop ? { prop, point: hit.point } : null;
  };
  const floorPoint = () => (ray.ray.intersectPlane(ground, hit3) ? [hit3.x, hit3.y] : null);
  // capture phase, so this runs before the camera controls decide to spin the view
  stage.addEventListener('pointerdown', (e) => {
    if (e.target !== renderer.domElement) return;
    aim(e);
    const target = whatIsHit();
    drag.down = { x: e.clientX, y: e.clientY, t: performance.now() };
    drag.target = target; drag.active = false;
    if (target) { controls.enabled = false; try { renderer.domElement.setPointerCapture(e.pointerId); } catch { /* fine */ } }
  }, { capture: true });
  renderer.domElement.addEventListener('pointermove', (e) => {
    if (!drag.target || !drag.down) return;
    if (!drag.active && Math.hypot(e.clientX - drag.down.x, e.clientY - drag.down.y) > 8) {
      drag.active = true;
      if (drag.target.prop) world.takeThing(drag.target.prop.name);
      else drag.target.bot.body.pickUp();
    }
    if (!drag.active) return;
    aim(e);
    const f = floorPoint();
    if (!f) return;
    if (drag.target.prop) world.moveHand(f[0], f[1]);
    else drag.target.bot.body.carryTo(f[0], f[1]);
  });
  const release = (e) => {
    if (drag.active) {
      if (drag.target.prop) world.dropThing();
      else drag.target.bot.body.putDown();
    } else if (drag.target && drag.down && performance.now() - drag.down.t < 450) {
      // a quick tap: poke a robot, flick a thing
      const pt = drag.target.point, dir = [pt.x - camera.position.x, pt.y - camera.position.y];
      if (drag.target.bot) drag.target.bot.body.poke(pt.toArray(), dir);
      else world.flick(drag.target.prop.name, dir, drag.target.prop.kind === 'ball' || drag.target.prop.name === 'ball' ? 0.55 : 0.35);
    }
    drag.down = null; drag.target = null; drag.active = false; controls.enabled = true;
    try { renderer.domElement.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
  };
  renderer.domElement.addEventListener('pointerup', release);
  renderer.domElement.addEventListener('pointercancel', release);

  // a picture from a robot's eye, for its thinking brain
  const rt = new THREE.WebGLRenderTarget(320, 240);
  rt.texture.colorSpace = THREE.SRGBColorSpace;
  const px = new Uint8Array(320 * 240 * 4), snap = document.createElement('canvas');
  snap.width = 320; snap.height = 240;
  const sctx = snap.getContext('2d'), img = sctx.createImageData(320, 240);
  const snapshot = (bot) => {
    placeEye(bot);
    renderer.setRenderTarget(rt); renderer.render(scene, eyeCam);
    renderer.readRenderTargetPixels(rt, 0, 0, 320, 240, px); renderer.setRenderTarget(null);
    for (let y = 0; y < 240; y++) img.data.set(px.subarray((239 - y) * 1280, (240 - y) * 1280), y * 1280);   // rows come upside down
    sctx.putImageData(img, 0, 0);
    return snap.toDataURL('image/jpeg', 0.75).split(',')[1];
  };

  return { camera, draw, snapshot, project };
}

// ---- the thinking brain (an AI model, with your Gemini key) -----------------------------------------
const FAST = 'gemini-3.5-flash-lite', BACKGROUND = 'gemma-4-26b-a4b-it';
const PER_DAY = { [FAST]: 500, [BACKGROUND]: 1500 };   // free plan, as reported; check yours in Google AI Studio
const ON_TEXT = 'On: Gemini 3.5 Flash Lite answers you, Gemma 4 thinks in between.';
const PAGES_URL = 'https://theagentredstone-cell.github.io/My-tiny-humanoid-playgrounf/';

function makeMind(room, view) {
  const mind = { lanes: {}, on: false, paused: false };
  const budget = new Budget({ perDay: PER_DAY, saved: store.get('robot-budget') });
  let asks = null, statusTimer = null;

  const setStatus = (text, cls = '', revert = false) => {
    const el = $('aiStatus');
    el.textContent = text; el.className = cls;
    clearTimeout(statusTimer);
    if (revert) statusTimer = setTimeout(() => { if (mind.on && !mind.paused) setStatus(ON_TEXT, 'on'); }, 8000);
  };
  const settings = () => ({ continuous: $('continuous').checked, demoGap: $('pace').value === 'lively' ? 15 : null });

  // each robot gets its own thinking brain (same key, same daily allowance, its own memory)
  function attach() {
    mind.paused = false;
    for (const bot of room.bots) {
      const key = `robot-memory-${bot.name}`;
      bot.thinker = new Thinker({
        brain: bot.brain, fast: asks.fast, background: asks.background, fastModel: FAST, backgroundModel: BACKGROUND, budget,
        look: async () => view.snapshot(bot),
        memory: store.get(key) ?? (bot.name === 'Robo' ? store.get('robot-memory') : null) ?? {},
        onMemory: (m) => store.set(key, m),
        settings: { ...settings(), name: bot.name, labels: { you: 'the person, watching you through their screen; they are not in the picture' } },
        onLog: (e) => {
          mind.lanes[bot.name] = e.kind === 'thinking' ? e.lane : null;
          if (e.kind === 'answer') store.set('robot-budget', budget);
          if (e.kind === 'error') {
            const busy = /\b503\b/.test(e.text), limit = /\b429\b/.test(e.text);
            setStatus(limit ? "Hit Google's free limit for now. Resting a bit." : busy ? 'Google is busy right now. It will keep trying.'
              : `A thought didn't work: ${e.text.slice(0, 120)}`, 'bad', true);
          }
        },
      });
    }
  }

  async function turnOn(key) {
    setStatus('Checking the key...');
    try {
      const res = await fetch(`${GEMINI_URL}/models`, { headers: { Authorization: `Bearer ${key}` } });
      if ([400, 401, 403].includes(res.status)) { setStatus("That key didn't work. Check it and try again.", 'bad'); return; }
      if (!res.ok) { setStatus(`Google answered ${res.status}. Try again in a minute.`, 'bad'); return; }
    } catch {
      setStatus("This copy of the page isn't allowed to reach Google. Open the GitHub Pages copy instead.", 'bad');
      return;
    }
    store.set('robot-key', key);
    asks = {
      fast: makeAsk({ model: FAST, backups: ['gemini-flash-lite-latest'], key }),
      background: makeAsk({ model: BACKGROUND, backups: [FAST], key, timeoutMs: 20000 }),
    };
    attach(); mind.on = true;
    $('aiOff').hidden = true; $('aiOn').hidden = false; $('key').value = '';
    $('talkNote').textContent = room.bots.length > 1
      ? 'Talk to them like people. Each robot thinks for itself, so more robots use more of the free allowance.'
      : 'Talk to it like a person: ask questions, ask for help, chat.';
    setPhrases(true);
    setStatus(ON_TEXT, 'on');
  }

  function turnOff() {
    store.del('robot-key'); asks = null; mind.on = false; mind.lanes = {}; mind.paused = false;
    for (const bot of room.bots) { bot.thinker = null; bot.resting = null; Object.assign(bot.brain, { quiet: false, onWant: null, mindBusy: false }); }
    $('aiOff').hidden = false; $('aiOn').hidden = true;
    $('talkNote').textContent = 'Without the thinking brain it only knows simple words.';
    setPhrases(false);
    setStatus('Off: it only knows simple words.');
  }

  $('keyForm').addEventListener('submit', (e) => { e.preventDefault(); const k = $('key').value.trim(); if (k) turnOn(k); });
  $('forget').addEventListener('click', turnOff);
  for (const id of ['continuous', 'pace']) $(id).addEventListener('change', () => { for (const b of room.bots) if (b.thinker) Object.assign(b.thinker.settings, settings()); });

  // Save the free allowance: the thinking brains rest when the page is hidden or nobody has tapped
  // or talked for 10 minutes. The robots keep going on their body brains (free) and wake up when you're back.
  const IDLE_MS = 10 * 60 * 1000;
  let lastActive = Date.now();
  function pause(why) {
    if (!mind.on || mind.paused) return;
    mind.paused = true; mind.lanes = {};
    for (const bot of room.bots) {
      if (bot.thinker) { bot.thinker.pending = null; bot.thinker.controller?.abort(); }   // nothing waiting in line either
      bot.resting = bot.thinker; bot.thinker = null;
      Object.assign(bot.brain, { quiet: false, onWant: null, mindBusy: false });
    }
    setStatus(why);
  }
  function wake() {
    lastActive = Date.now();
    if (!mind.paused) return;
    mind.paused = false;
    for (const bot of room.bots) {
      bot.thinker = bot.resting; bot.resting = null;
      if (bot.thinker) Object.assign(bot.brain, { quiet: true, onWant: (w) => bot.thinker.want(w) });
    }
    setStatus(ON_TEXT, 'on');
  }
  for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, wake, { capture: true });
  setInterval(() => {
    if (document.hidden) pause('Resting while the page is hidden. Tap or talk to wake it.');
    else if (Date.now() - lastActive > IDLE_MS) pause('Resting to save your free allowance (nobody around for 10 minutes). Tap or talk to wake it.');
  }, 2000);

  mind.hear = (text) => { wake(); room.say(text, $('to').value || null); };
  mind.reset = () => { room.reset(); if (asks) attach(); };      // fresh brains need their thinking brains plugged back in
  mind.usage = () => {
    const t = room.bots[ui.selected].thinker;
    const next = t && Number.isFinite(t.nextQuiet) && t.settings.continuous
      ? ` ${room.bots[ui.selected].name}'s next quiet thought in about ${Math.max(0, Math.round(t.nextQuiet - t.brain.t))} s.` : '';
    return `Used today: ${budget.used(FAST)} of about 500 answers and ${budget.used(BACKGROUND)} of about 1,500 quiet thoughts.${next}`;
  };
  // Claude's own pages can't reach Google; point to the copy that can
  if (!/github\.io$|^localhost$|^127\./.test(location.hostname)) {
    $('aiStatus').insertAdjacentHTML('afterend', `<p class="note">This copy can't reach Google. To use the thinking brain, open the <a href="${PAGES_URL}" target="_blank" rel="noopener">GitHub Pages copy</a> and paste your key there.</p>`);
  }
  const saved = store.get('robot-key');
  if (saved) turnOn(saved);
  return mind;
}

// ---- the robots' minds on screen ------------------------------------------------------------------
const FEELINGS = [
  ['energy', 'Battery', (v) => v < 0.2],
  ['bored', 'Bored', (v) => v > 0.7],
  ['lonely', 'Lonely', (v) => v > 0.8],
  ['startled', 'Startled', (v) => v > 0.5],
];
$('feelings').innerHTML = FEELINGS.map(([k, label]) =>
  `<div class="feel" id="f-${k}"><span>${label}</span><span class="bar"><i></i></span><b></b></div>`).join('');

const bubbles = new Map();
function bubbleFor(bot) {
  if (!bubbles.has(bot)) {
    const say = document.createElement('div'), think = document.createElement('div');
    say.className = 'bub say'; think.className = 'bub think';
    say.style.opacity = think.style.opacity = 0;
    stage.append(say, think);
    bubbles.set(bot, { say, think });
  }
  return bubbles.get(bot);
}

let shownLog = '', frameNo = 0;
const spoken = new Map();
function showMind(room, mind, view) {
  const many = room.bots.length > 1;
  // speech bubbles follow each robot's head (every frame, so they don't lag)
  for (const bot of room.bots) {
    const b = bot.brain, el = bubbleFor(bot), p = bot.body.pos(bot.body.ids.torso);
    const at = view.project([p[0], p[1], p[2] + 0.13]);
    const sayOn = !!at && b.bubble.sayUntil > b.t, thinkOn = !!at && b.bubble.thinkUntil > b.t && room.bots[ui.selected] === bot;
    el.say.style.opacity = sayOn ? 1 : 0; el.think.style.opacity = thinkOn ? 1 : 0;
    if (sayOn) {
      el.say.style.left = `${at[0]}px`; el.say.style.top = `${at[1] - 6}px`;
      el.say.replaceChildren(...(many ? [Object.assign(document.createElement('b'), { textContent: `${bot.name}:` })] : []), b.bubble.say);
    }
    if (thinkOn) { el.think.style.left = `${at[0]}px`; el.think.style.top = `${at[1] - (sayOn ? 48 : 6)}px`; el.think.textContent = b.bubble.think; }
  }
  if (frameNo++ % 4) return;
  const bot = room.bots[ui.selected], brain = bot.brain;
  $('doing').textContent = many ? `${bot.name}: ${brain.doing}` : brain.doing;
  for (const [k, , warn] of FEELINGS) {
    const v = brain.feel[k], row = $(`f-${k}`);
    row.querySelector('i').style.width = `${Math.round(v * 100)}%`;
    row.querySelector('b').textContent = `${Math.round(v * 100)}%`;
    row.classList.toggle('warn', warn(v));
  }
  const thinking = room.bots.find((b) => mind.lanes[b.name]);
  const chip = $('mind');
  chip.style.opacity = thinking ? 1 : 0;
  if (thinking) {
    const lane = mind.lanes[thinking.name];
    chip.textContent = `${many ? `${thinking.name} is ` : ''}${lane === 'fast' ? 'thinking...' : 'having a quiet thought...'}`;
    chip.className = lane;
  }
  if (mind.on && frameNo % 60 === 1) $('usage').textContent = mind.usage();
  const fallen = room.bots.find((b) => b.brain.state === 'fallen');
  $('help').style.display = fallen ? 'block' : 'none';
  if (fallen) { $('help').textContent = many ? `Stand ${fallen.name} back up` : 'Stand it back up'; $('help').dataset.bot = fallen.name; }
  $('lift').textContent = bot.body.held ? 'Put it down' : 'Pick it up';
  // everything everyone said and thought, newest first
  const entries = room.bots.flatMap((b) => b.brain.log.slice(0, 14).map((l) => ({ ...l, who: b.name })));
  entries.sort((a, b) => b.t - a.t);
  const top = entries.slice(0, 16);
  const key = top.map((l) => l.t + l.text).join('|');
  if (key !== shownLog) {
    shownLog = key;
    $('log').replaceChildren(...top.map((l) => {
      const li = document.createElement('li');
      li.className = l.kind;
      const who = many ? `${l.who} ` : '';
      li.textContent = l.kind === 'say' ? `${who}said: "${l.text}"` : l.kind === 'heard' ? `${many ? `${l.who} heard ` : 'You: '}"${l.text}"` : `${who}thought: ${l.text}`;
      return li;
    }));
  }
  speakNew(room);
}

// Their voices: the browser's own speech, a different pitch for each robot.
function speakNew(room) {
  room.bots.forEach((bot, i) => {
    const log = bot.brain.log;
    if (!$('voice').checked || !('speechSynthesis' in window)) { spoken.set(bot, log[0]); return; }
    const fresh = [];
    for (const l of log) { if (l === spoken.get(bot) || fresh.length >= 2) break; if (l.kind === 'say') fresh.push(l); }
    spoken.set(bot, log[0]);
    for (const l of fresh.reverse()) {
      const u = new SpeechSynthesisUtterance(l.text.replace(/[:;]-?[)D(]/g, ''));
      u.pitch = VOICES[i % VOICES.length]; u.rate = 1.05;
      speechSynthesis.speak(u);
    }
  });
}

const PHRASES = {
  simple: ['hello', 'find my keys', 'follow me', 'kick the ball', "let's play hide and seek", 'go to the ball',
    'point at the block', 'keep guard', 'stop guarding', 'come here', 'dance', 'good robot', 'take a nap', 'stop'],
  ai: ["How's it going?", 'Can you find my keys?', 'Follow me!', "Let's play hide and seek with the ball", 'Kick the ball',
    'Set a timer for 1 minute', 'What do you see?', 'Keep guard for me', 'You can stop guarding', 'Tell me a joke'],
  clawSimple: ['bring me the ball', 'pick up the block', 'drop it'],
  clawAi: ['Bring me the red ball', 'Can you fetch the green block?'],
};
function setPhrases(ai) {
  const claw = $('clawOpt').checked;
  const list = [...(claw ? PHRASES[ai ? 'clawAi' : 'clawSimple'] : []), ...PHRASES[ai ? 'ai' : 'simple']];
  $('phrases').innerHTML = list.map((p) => `<button type="button" class="chip">${p}</button>`).join('');
  $('words').placeholder = ai ? 'Say anything' : 'Try: find my keys';
}

// ---- buttons --------------------------------------------------------------------------------------
const ADDABLE = [['ball', 'Ball'], ['block', 'Block'], ['cup', 'Cup'], ['cookie', 'Cookie'], ['book', 'Book'], ['car', 'Toy car']];

function wireControls(world, room, mind) {
  const many = room.bots.length > 1;
  const opts = (sel, list) => { sel.innerHTML = list.map(([v, t]) => `<option value="${v}">${t}</option>`).join(''); };
  opts($('who'), room.bots.map((b, i) => [i, b.name]));
  opts($('to'), [['', 'Everyone'], ...room.bots.map((b) => [b.name, b.name])]);
  $('whoRow').hidden = $('toRow').hidden = !many;
  $('who').addEventListener('change', () => { ui.selected = Number($('who').value); });
  if (!mind.on) setPhrases(false);
  $('phrases').addEventListener('click', (e) => { if (e.target.matches('button')) mind.hear(e.target.textContent); });
  $('talk').addEventListener('submit', (e) => {
    e.preventDefault();
    const w = $('words').value.trim();
    if (w) { mind.hear(w); $('words').value = ''; }
  });
  $('voice').addEventListener('change', () => {
    // phones only allow speech that starts from a tap, so say something right away
    if ($('voice').checked && 'speechSynthesis' in window) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance('Okay!'), { pitch: 1.6 }));
  });
  // talking out loud, where the browser can turn speech into text
  const Listen = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (Listen) {
    const mic = $('mic');
    mic.hidden = false;
    mic.addEventListener('click', () => {
      const r = new Listen();
      r.lang = 'en-US'; r.interimResults = false; r.maxAlternatives = 1;
      r.onresult = (e) => { const said = e.results[0][0].transcript; if (said.trim()) mind.hear(said); };
      r.onerror = (e) => { $('talkNote').textContent = e.error === 'not-allowed' ? "The microphone isn't allowed here. Type instead." : `Couldn't hear that (${e.error}).`; };
      r.onend = () => { mic.classList.remove('listening'); mic.textContent = 'Talk'; };
      mic.classList.add('listening'); mic.textContent = 'Listening...';
      try { r.start(); } catch { r.onend(); }
    });
  }
  const watched = () => room.bots[ui.selected].body;
  $('lift').addEventListener('click', () => (watched().held ? watched().putDown() : watched().pickUp()));
  $('roll').addEventListener('click', () => watched().rollBall());
  $('batt').addEventListener('click', () => { watched().battery = 1; });
  $('stand').addEventListener('click', () => watched().standUp());
  $('help').addEventListener('click', () => room.bot($('help').dataset.bot ?? room.bots[0].name)?.body.standUp());
  $('reset').addEventListener('click', () => mind.reset());
  $('clawOpt').addEventListener('change', () => { store.set('robot-claw', $('clawOpt').checked); location.reload(); });
  $('robots').addEventListener('change', () => { store.set('robot-count', Number($('robots').value)); location.reload(); });

  // add things to the room, in front of the robot you're watching
  $('addThings').innerHTML = ADDABLE.map(([kind, label]) => `<button type="button" class="chip" data-kind="${kind}">${label}</button>`).join('');
  $('addThings').addEventListener('click', (e) => {
    const kind = e.target.dataset?.kind;
    if (!kind) return;
    const free = world.props.find((p) => p.extra && p.kind === kind && !world.inRoom(p));
    if (!free) { $('roomNote').textContent = `All the ${kind === 'car' ? 'toy car' : kind}s are out already. Tidy up to put things away.`; return; }
    const b = watched(), p = b.pos(b.ids.torso), R = b.rot(b.ids.torso);
    const a = Math.atan2(R[3], R[0]) + (Math.random() - 0.5) * 1.2, r = 0.25 + Math.random() * 0.12;
    world.addThing(free.name, p[0] + r * Math.cos(a), p[1] + r * Math.sin(a));
    $('roomNote').textContent = `Added a ${free.name}.`;
  });
  $('tidy').addEventListener('click', () => {
    for (const p of world.props) if (p.extra) world.removeThing(p.name);
    $('roomNote').textContent = 'Put the extra things away.';
  });
}

start().catch((err) => {
  console.error(err);
  const el = $('loading');
  if (el) el.textContent = `Something went wrong while loading: ${err.message}`;
});
