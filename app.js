// Playground page: runs the physics, the robot's brain, the 3D view and the buttons.
import * as THREE from 'three';
import { OrbitControls } from './vendor/OrbitControls.js';
import loadMujoco from './vendor/mujoco.js';
import { Brain, HZ } from './brain.js';
import { SimBody, withClaw } from './simbody.js';
import { Thinker, Budget } from './thinker.js';
import { makeAsk, GEMINI_URL } from './llm.js';

const $ = (id) => document.getElementById(id);
const stage = $('stage');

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
  const [xml, dials, clawXml] = await Promise.all([
    fetchFirst(['./robot.xml', '../sim/robot.xml']),
    fetchFirst(['./walk_dials.json', '../sim/walk_dials.json'], 'json'),
    claw ? fetchFirst(['./claw.xml', '../sim/claw.xml']) : null,
  ]);
  const body = new SimBody(mujoco, claw ? withClaw(xml, clawXml) : xml);
  $('clawOpt').checked = claw;
  $('clawOpt').addEventListener('change', () => { store.set('robot-claw', $('clawOpt').checked); location.reload(); });
  const brain = new Brain(dials.dials);
  const view = makeView(body);
  const mind = makeMind(body, brain, view);
  wireControls(body, brain, mind);
  $('loading').remove();

  let last = performance.now(), acc = 0;
  const tick = 1 / HZ;
  const frame = (now) => {
    acc += Math.min(0.1, (now - last) / 1000); last = now;
    let n = 0;
    body.viewer = view.camera.position.toArray();
    while (acc >= tick && n < 6) { body.setTargets(brain.tick(body.senses())); mind.tick(); body.step(); acc -= tick; n++; }
    if (n === 6) acc = 0;   // slow device: run slower than real time instead of falling behind
    view.draw();
    showMind(brain, body, mind);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

// ---- 3D view ------------------------------------------------------------------------------------
function makeView(body) {
  const { model: m, data: d } = body;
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
  const torsoId = body.ids.torso, eyeId = body.ids.eye;
  const inset = { w: 0, h: 0 };

  const resize = () => {
    const w = stage.clientWidth, h = stage.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    inset.w = Math.round(Math.min(w * 0.32, 230)); inset.h = Math.round(inset.w * 0.75);
    $('eyeLabel').style.bottom = `${inset.h + 16}px`;
  };
  new ResizeObserver(resize).observe(stage);
  resize();

  const follow = new THREE.Vector3();
  const draw = () => {
    const xp = d.geom_xpos, xm = d.geom_xmat;
    for (const mesh of meshes) {
      const g = mesh.userData.geom, R = xm.subarray(9 * g, 9 * g + 9);
      mesh.matrix.set(R[0], R[1], R[2], xp[3 * g], R[3], R[4], R[5], xp[3 * g + 1], R[6], R[7], R[8], xp[3 * g + 2], 0, 0, 0, 1);
      mesh.matrixWorldNeedsUpdate = true;
    }
    // camera follows the robot
    const p = body.pos(torsoId);
    follow.set(p[0], p[1], 0.09);
    const delta = follow.clone().sub(controls.target).multiplyScalar(0.08);
    controls.target.add(delta); camera.position.add(delta);
    controls.update();
    sun.position.set(p[0] + 0.6, p[1] - 0.4, 1.4); sun.target.position.set(p[0], p[1], 0);

    const W = renderer.domElement.width / renderer.getPixelRatio(), H = renderer.domElement.height / renderer.getPixelRatio();
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, W, H);
    renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, camera);
    // what the robot's webcam sees
    const cp = d.cam_xpos, cm = d.cam_xmat.subarray(9 * eyeId, 9 * eyeId + 9);
    eyeCam.matrix.set(cm[0], cm[1], cm[2], cp[3 * eyeId], cm[3], cm[4], cm[5], cp[3 * eyeId + 1], cm[6], cm[7], cm[8], cp[3 * eyeId + 2], 0, 0, 0, 1);
    eyeCam.matrixWorldNeedsUpdate = true;
    const x = W - inset.w - 10, y = 10;
    renderer.setScissorTest(true);
    renderer.setScissor(x - 3, y - 3, inset.w + 6, inset.h + 6); renderer.setClearColor(0xffffff); renderer.clear();
    renderer.setViewport(x, y, inset.w, inset.h); renderer.setScissor(x, y, inset.w, inset.h);
    renderer.render(scene, eyeCam);
    renderer.setScissorTest(false);
  };

  // taps: poke the robot, flick things
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
  let downAt = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { downAt = { x: e.clientX, y: e.clientY, t: performance.now() }; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!downAt || Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 8 || performance.now() - downAt.t > 450) return;
    const r = renderer.domElement.getBoundingClientRect();
    ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    const hit = ray.intersectObjects(meshes, false)[0];
    if (!hit) return;
    const dir = [hit.point.x - camera.position.x, hit.point.y - camera.position.y];
    const { root } = hit.object.userData;
    if (root === torsoId) body.poke(hit.point.toArray(), dir);
    else {
      const name = Object.entries(body.ids.props).find(([, b]) => b === root)?.[0];
      if (name) body.flick(name, dir, name === 'ball' ? 0.55 : 0.35);
    }
  });

  // a picture from the robot's eye, for the thinking brain
  const rt = new THREE.WebGLRenderTarget(320, 240);
  rt.texture.colorSpace = THREE.SRGBColorSpace;
  const px = new Uint8Array(320 * 240 * 4), snap = document.createElement('canvas');
  snap.width = 320; snap.height = 240;
  const sctx = snap.getContext('2d'), img = sctx.createImageData(320, 240);
  const snapshot = () => {
    renderer.setRenderTarget(rt); renderer.render(scene, eyeCam);
    renderer.readRenderTargetPixels(rt, 0, 0, 320, 240, px); renderer.setRenderTarget(null);
    for (let y = 0; y < 240; y++) img.data.set(px.subarray((239 - y) * 1280, (240 - y) * 1280), y * 1280);   // rows come upside down
    sctx.putImageData(img, 0, 0);
    return snap.toDataURL('image/jpeg', 0.75).split(',')[1];
  };

  return { camera, draw, snapshot };
}

// ---- the thinking brain (an AI model, with your Gemini key) -----------------------------------------
const FAST = 'gemini-3.5-flash-lite', BACKGROUND = 'gemma-4-26b-a4b-it';
const PER_DAY = { [FAST]: 500, [BACKGROUND]: 1500 };   // free plan, as reported; check yours in Google AI Studio
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: not saved */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* nothing saved */ } },
};
const ON_TEXT = 'On: Gemini 3.5 Flash Lite answers you, Gemma 4 thinks in between.';
const PAGES_URL = 'https://theagentredstone-cell.github.io/My-tiny-humanoid-playgrounf/';

function makeMind(body, brain, view) {
  const mind = { thinker: null, lane: null };
  const budget = new Budget({ perDay: PER_DAY, saved: store.get('robot-budget') });
  const memory = store.get('robot-memory') ?? {};
  let asks = null, statusTimer = null;

  const setStatus = (text, cls = '', revert = false) => {
    const el = $('aiStatus');
    el.textContent = text; el.className = cls;
    clearTimeout(statusTimer);
    if (revert) statusTimer = setTimeout(() => { if (mind.thinker) setStatus(ON_TEXT, 'on'); }, 8000);
  };
  const settings = () => ({ continuous: $('continuous').checked, demoGap: $('pace').value === 'lively' ? 15 : null });

  function attach() {
    mind.thinker = new Thinker({
      brain, fast: asks.fast, background: asks.background, fastModel: FAST, backgroundModel: BACKGROUND, budget,
      look: async () => view.snapshot(),
      memory, onMemory: (m) => store.set('robot-memory', m),
      settings: { ...settings(), labels: { you: 'the person, watching you through their screen; they are not in the picture' } },
      onLog: (e) => {
        mind.lane = e.kind === 'thinking' ? e.lane : null;
        if (e.kind === 'answer') store.set('robot-budget', budget);
        if (e.kind === 'error') {
          const busy = /\b503\b/.test(e.text), limit = /\b429\b/.test(e.text);
          setStatus(limit ? "Hit Google's free limit for now. Resting a bit." : busy ? 'Google is busy right now. It will keep trying.'
            : `A thought didn't work: ${e.text.slice(0, 120)}`, 'bad', true);
        }
      },
    });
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
    attach();
    $('aiOff').hidden = true; $('aiOn').hidden = false; $('key').value = '';
    $('talkNote').textContent = 'Talk to it like a person: ask questions, ask for help, chat.';
    setPhrases(true);
    setStatus(ON_TEXT, 'on');
  }

  function turnOff() {
    store.del('robot-key'); asks = null; mind.thinker = null; mind.lane = null;
    Object.assign(brain, { quiet: false, onWant: null, mindBusy: false });
    $('aiOff').hidden = false; $('aiOn').hidden = true;
    $('talkNote').textContent = 'Without the thinking brain it only knows simple words.';
    setPhrases(false);
    setStatus('Off: it only knows simple words.');
  }

  $('keyForm').addEventListener('submit', (e) => { e.preventDefault(); const k = $('key').value.trim(); if (k) turnOn(k); });
  $('forget').addEventListener('click', turnOff);
  for (const id of ['continuous', 'pace']) $(id).addEventListener('change', () => { if (mind.thinker) Object.assign(mind.thinker.settings, settings()); });

  mind.tick = () => mind.thinker?.tick();
  mind.hear = (text) => (mind.thinker ? mind.thinker.hear(text) : brain.hear(text));
  mind.reset = () => { if (asks) attach(); };          // a fresh brain needs its thinking brain plugged back in
  mind.usage = () => {
    const next = mind.thinker && Number.isFinite(mind.thinker.nextQuiet) && mind.thinker.settings.continuous
      ? ` Next quiet thought in about ${Math.max(0, Math.round(mind.thinker.nextQuiet - brain.t))} s.` : '';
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

// ---- the robot's mind on screen ------------------------------------------------------------------
const FEELINGS = [
  ['energy', 'Battery', (v) => v < 0.2],
  ['bored', 'Bored', (v) => v > 0.7],
  ['lonely', 'Lonely', (v) => v > 0.8],
  ['startled', 'Startled', (v) => v > 0.5],
];
$('feelings').innerHTML = FEELINGS.map(([k, label]) =>
  `<div class="feel" id="f-${k}"><span>${label}</span><span class="bar"><i></i></span><b></b></div>`).join('');

let shownLog = null, spokenLog = null, frameNo = 0;
function showMind(brain, body, mind) {
  if (frameNo++ % 4) return;
  const chip = $('mind');
  chip.style.opacity = mind.lane ? 1 : 0;
  if (mind.lane) { chip.textContent = mind.lane === 'fast' ? 'thinking...' : 'quiet thought...'; chip.className = mind.lane; }
  if (mind.thinker && frameNo % 60 === 1) $('usage').textContent = mind.usage();
  speakNew(brain);
  const t = brain.t;
  $('doing').textContent = brain.doing;
  for (const [k, , warn] of FEELINGS) {
    const v = brain.feel[k], row = $(`f-${k}`);
    row.querySelector('i').style.width = `${Math.round(v * 100)}%`;
    row.querySelector('b').textContent = `${Math.round(v * 100)}%`;
    row.classList.toggle('warn', warn(v));
  }
  const say = $('say'), think = $('think');
  say.style.opacity = brain.bubble.sayUntil > t ? 1 : 0;
  if (brain.bubble.sayUntil > t) say.textContent = brain.bubble.say;
  think.style.opacity = brain.bubble.thinkUntil > t ? 1 : 0;
  if (brain.bubble.thinkUntil > t) think.textContent = brain.bubble.think;
  think.style.top = brain.bubble.sayUntil > t ? '62px' : '12px';
  $('help').style.display = brain.state === 'fallen' ? 'block' : 'none';
  $('lift').textContent = body.held ? 'Put it down' : 'Pick it up';
  if (brain.log[0] !== shownLog) {
    shownLog = brain.log[0];
    const ul = $('log');
    ul.replaceChildren(...brain.log.slice(0, 14).map((l) => {
      const li = document.createElement('li');
      li.className = l.kind;
      li.textContent = l.kind === 'say' ? `Said: "${l.text}"` : l.kind === 'heard' ? `You: "${l.text}"` : `Thought: ${l.text}`;
      return li;
    }));
  }
}

// Its voice: the browser's own speech, a little high and quick.
function speakNew(brain) {
  if (!$('voice').checked || !('speechSynthesis' in window)) { spokenLog = brain.log[0]; return; }
  const fresh = [];
  for (const l of brain.log) { if (l === spokenLog || fresh.length >= 2) break; if (l.kind === 'say') fresh.push(l); }
  spokenLog = brain.log[0];
  for (const l of fresh.reverse()) {
    const u = new SpeechSynthesisUtterance(l.text.replace(/[:;]-?[)D(]/g, ''));
    u.pitch = 1.6; u.rate = 1.05;
    speechSynthesis.speak(u);
  }
}

const PHRASES = {
  simple: ['hello', 'find my keys', 'go to the ball', 'point at the block', 'keep guard', 'stop guarding',
    'turn left', 'walk forward', 'dance', 'good robot', 'take a nap', 'stop'],
  ai: ["How's it going?", 'Can you find my keys?', 'Set a timer for 1 minute', 'What do you see?',
    'Keep guard for me', 'You can stop guarding', 'Tell me a joke', 'Go check out the green block'],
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
function wireControls(body, brain, mind) {
  if (!mind.thinker) setPhrases(false);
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
  $('lift').addEventListener('click', () => (body.held ? body.putDown() : body.pickUp()));
  $('roll').addEventListener('click', () => body.rollBall());
  $('batt').addEventListener('click', () => { body.battery = 1; });
  $('stand').addEventListener('click', () => body.standUp());
  $('help').addEventListener('click', () => body.standUp());
  $('reset').addEventListener('click', () => { body.reset(); brain.reset(); mind.reset(); });
}

start().catch((err) => {
  console.error(err);
  const el = $('loading');
  if (el) el.textContent = `Something went wrong while loading: ${err.message}`;
});
