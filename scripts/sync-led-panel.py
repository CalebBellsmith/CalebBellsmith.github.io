#!/usr/bin/env python3
"""Copy the LED Matrix control panel from the LED project into funky/led/ and re-apply
the website's changes on top.

The panel's source of truth is the LED project (app/web/, also bundled into the Mac app).
The site adds: a neon skin, a Web Bluetooth link (funky/led/link.js, which is site-only
and never copied over), connection logging, and a Microphone / This computer's sound switch
for Music mode. Every patch must apply exactly once, so if the source has moved on in a way
that breaks one, this stops and says which, rather than publishing a half-patched panel.

    python3 scripts/sync-led-panel.py [path/to/led_matrix_control/app/web]

Never copies app/pairing.json: the pairing key must not be published.
"""
import shutil
import sys
from pathlib import Path

SRC = Path(sys.argv[1] if len(sys.argv) > 1 else
           Path.home() / "Downloads/VueReal/led_matrix_control/app/web")
DST = Path(__file__).resolve().parent.parent / "funky" / "led"
COPY = ["app.js", "effects.js", "style.css", "index.html"]     # link.js stays the site's own


def patch(name, old, new):
    p = DST / name
    s = p.read_bytes().decode("utf-8").replace("\r\n", "\n")
    if s.count(old) != 1:
        sys.exit(f"{name}: expected exactly one match for:\n{old[:200]}\n(the source changed; update this patch)")
    p.write_bytes(s.replace(old, new).encode("utf-8"))     # same bytes on Mac and Windows


for f in COPY:
    shutil.copy2(SRC / f, DST / f)

# ---------- app.js ----------
patch("app.js", """    'rejected': 'Board has the wrong key',
  };""", """    'rejected': 'Board has the wrong key',
    'needs-pairing': 'Pair this browser',
    'ready': 'Connect to board',
  };""")

patch("app.js", """    else if (link.kind === 'preview') note.textContent = 'Simulated preview. Controlling the board needs the Mac app.';""",
"""    else if (link.kind === 'preview') note.textContent = 'Simulated preview. Controlling the board needs Chrome, Edge or Arc (Web Bluetooth) or the Mac app.';
    else if (link.kind === 'web' && lastDetail) note.textContent = lastDetail;
    else if (link.kind === 'web' && !readyToConnect()) note.textContent = 'Simulated preview. Use the button above to connect to the board.';""")

patch("app.js", """  function updateNote() {""", """  function readyToConnect() {
    return !['ready', 'needs-pairing'].includes($('link').dataset.state);
  }

  let lastDetail = '';
  function updateNote() {""")

patch("app.js", """    $('link').title = msg.detail || 'Click to search again';""", """    $('link').title = msg.detail || 'Click to search again';
    lastDetail = paired ? '' : (msg.detail || '');""")

patch("app.js", """      : 'Music mode listens through the Mac app.';""", """      : link.kind === 'web' ? 'Pick what drives the board: the microphone, or whatever this computer is playing.'
      : 'Music mode listens through the Mac app.';""")

patch("app.js", """  link.on('state', ({ line }) => applyBoardState(line));""", """  link.on('state', ({ line }) => applyBoardState(line));

  // Web Bluetooth connection steps: into the Console, which opens itself when something fails
  link.on('debug', ({ line }) => {
    log(line, 'sys');
    if (/^(Stopped|Picker|Couldn't|The board closed|Listening)/.test(line)) $('log').closest('details').open = true;
  });

  // Music source (browser only): the microphone, or the sound this computer is playing
  $('audioSource').hidden = link.kind !== 'web';
  $('audioSource').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-src]');
    if (b) link.setAudioSource(b.dataset.src);       // must run inside the click: Chrome's share window needs it
  });
  link.on('audiosource', ({ src, note }) => {
    $('audioSource').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.src === src));
    $('audioSourceNote').textContent = note || '';
    $('audioSourceNote').hidden = !note;
  });""")

# ---------- index.html ----------
patch("index.html", """  <link rel="stylesheet" href="style.css">""", """  <meta name="robots" content="noindex, nofollow">
  <link rel="stylesheet" href="style.css">
  <style>
    /* Neon skin for the funky side; the Mac app keeps its own colours */
    :root { --bg: #07060d; --stage: #05040a; --panel: #0f0c1d; --raise: #1a1530; --raise-hover: #241d42;
            --line: #2b2450; --text: #e9e6ff; --muted: #8e88b8; --accent: #00f0ff; --ok: #39ff9f; }
    .panel-head h1 { letter-spacing: 0.06em; text-shadow: 0 0 10px rgba(0, 240, 255, 0.5); }
    .audio-src { margin: 0 0 10px; }
    .audio-src button.on, .music-set button.on { background: rgba(0, 240, 255, 0.18); color: #00f0ff; }
    .link[data-state="ready"], .link[data-state="needs-pairing"], .link[data-state="bluetooth-off"] { border-color: #ff2bd6; box-shadow: 0 0 10px rgba(255, 43, 214, 0.45); }
  </style>""")

patch("index.html", """        <p class="hint" id="musicHint">The Mac's microphone drives the board while this mode is on.</p>""",
"""        <p class="hint" id="musicHint">This computer's microphone drives the board while this mode is on.</p>
        <div class="seg seg-small audio-src" role="group" aria-label="Sound source" id="audioSource" hidden>
          <button type="button" data-src="mic" class="on">Microphone</button>
          <button type="button" data-src="system">This computer's sound</button>
        </div>
        <p class="hint" id="audioSourceNote" hidden></p>""")

# The pairing key and service ID must never reach the website
secret = SRC.parent / "pairing.json"
if secret.exists():
    import json
    pj = json.loads(secret.read_text(encoding="utf-8"))
    for f in DST.iterdir():
        text = f.read_text(encoding="utf-8", errors="ignore").lower() if f.is_file() else ""
        if pj["key"].lower() in text or pj["serviceUUID"].lower() in text:
            sys.exit(f"Refusing: pairing data found in funky/led/{f.name}")
print("Synced", ", ".join(COPY), "from", SRC)
