# Tiny humanoid playground

A simulated 8-inch walking robot you can poke, pick up, roll a ball at, and talk to. It has reflexes
(it knows when it's falling, picked up or poked), wants (boredom, loneliness, a battery that runs
down), and jobs it can do (find lost keys, keep guard, keep timers).

**Open it:** https://theagentredstone-cell.github.io/My-tiny-humanoid-playgrounf/

## The thinking brain

Paste a Gemini API key into the "Thinking brain" box to let an AI model run its mind. A free key comes
from [Google AI Studio](https://aistudio.google.com/apikey).

- Gemini 3.5 Flash Lite answers when something happens (you talk to it, it falls, a timer goes off).
- Gemma 4 keeps a stream of quiet thoughts going in between, paced so the free daily allowance lasts.
- It sees through its own eye camera: each thought includes a picture of what it's looking at.

The key is saved only in your browser (localStorage) on that device and is sent only to Google.
"Turn off and forget key" removes it. Without a key, the robot still works with a small word list.

On phones and browsers that support it, the **Talk** button lets you speak to it, and "Say its words out
loud" gives it a voice.

## Made with

- [MuJoCo](https://mujoco.org/) physics (WebAssembly build), Apache License 2.0
- [three.js](https://threejs.org/) 3D graphics, MIT License

See `vendor/LICENSES.md`.
