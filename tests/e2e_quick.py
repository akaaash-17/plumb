"""Quick-flow test in headless Chrome: automatic ball search + two stump taps.

    python3 tests/e2e_quick.py cases.json
cases.json: {"name": {"video": "tests/videos/x.mp4", "base": [x, y], "top": [x, y], "settings": {...}, "delivery": 0, "truth": "NOT OUT"}}
For synthetic videos (*.webm with a .json), pass {"name": {"video": "...webm", "synthetic": true}}
and the stump points and truth are read from the simulator's file.
"""
import json, os, sys, threading, functools, http.server, socketserver, time
from playwright.sync_api import sync_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
APP = os.path.basename(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))
class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
httpd = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(Q, directory=ROOT))
threading.Thread(target=httpd.serve_forever, daemon=True).start()
port = httpd.server_address[1]
cases = json.load(open(sys.argv[1]))
ok = 0; n = 0
with sync_playwright() as p:
    exe = '/usr/bin/google-chrome' if os.path.exists('/usr/bin/google-chrome') else None
    b = p.chromium.launch(executable_path=exe, args=['--autoplay-policy=no-user-gesture-required'])
    pg = b.new_page(viewport={'width': 412, 'height': 915})
    pg.on('pageerror', lambda e: print('PAGE ERROR', e))
    for name, c in cases.items():
        pg.goto(f'http://127.0.0.1:{port}/{APP}/index.html?nosw'); pg.evaluate('()=>localStorage.clear()')
        pg.goto(f'http://127.0.0.1:{port}/{APP}/index.html?nosw')
        o = dict(c)
        if c.get('synthetic'):
            m = json.load(open(c['video'] + '.json'))
            t = m.get('tapsStart', m['taps'])
            o.update(base=[(t['farL'][0] + t['farR'][0]) / 2, (t['farL'][1] + t['farR'][1]) / 2], top=t['top'], calFrame='start',
                     settings={'pitchLength': m['settings']['pitchLength'], 'cameraBehind': m['settings'].get('cameraBehind', 3), 'cameraHeight': m['settings'].get('cameraHeight', 1.5)})
            o['truth'] = m['truth']['decision']; o['trueSpeed'] = m['truth']['speedKmh']; o['trueStart'] = m['startFrame']; o['trueEnd'] = m['endFrame']
        rel = '/' + os.path.relpath(os.path.abspath(c['video']), ROOT).replace(os.sep, '/')
        t0 = time.time()
        r = pg.evaluate('([u,o])=>PlumbTest.quick(u,o)', [rel, o])
        dt = time.time() - t0
        n += 1; good = r.get('decision') == o.get('truth'); ok += good
        print('   bounce', r.get('bounce'), 'impact', r.get('impact'), 'n', r.get('points'), 'moving', r.get('motionUsed'), 'slow', r.get('autoSlow'), 'pitch', r.get('autoPitch'), 'sizeRatio', r.get('sizeRatio'), r.get('reason')); print(f"{name:14} truth {str(o.get('truth')):14} plumb {str(r.get('decision')):14} {'OK ' if good else '-- '} found {r.get('found')} start {r.get('start')} "
              f"(true {o.get('trueStart')}) speed {r.get('speedKmh') or 0:.0f} (true {o.get('trueSpeed') or 0:.0f}) {r.get('method')} conf {json.dumps({k: round(v, 2) for k, v in (r.get('conf') or {}).items()})} "
              f"{'probs ' + str(r.get('problems')) if r.get('problems') else ''} {dt:.0f}s")
        pg.screenshot(path=f"/tmp/quick_{name}.png")
    b.close()
httpd.shutdown()
print(f'\n{ok}/{n} match')
