"""End-to-end test in a real browser (headless Chrome).

    python3 tests/make_test_video.py 8 60 tests/videos/d8.webm   # make some videos first
    python3 tests/e2e_browser.py tests/videos/*.webm

For each video it opens Plumb, lets the browser detect the frame rate,
seeks frame by frame, tracks the ball, fits the camera and the flight, and
compares Plumb's decision with the simulator's true answer.
"""
import json, os, sys, threading, functools, http.server, socketserver
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
APP = os.path.basename(os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass

def serve():
    handler = functools.partial(Quiet, directory=ROOT)
    httpd = socketserver.TCPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd

def main(videos):
    httpd = serve(); port = httpd.server_address[1]
    rows, ok = [], 0
    with sync_playwright() as p:
        exe = '/usr/bin/google-chrome' if os.path.exists('/usr/bin/google-chrome') else None
        b = p.chromium.launch(executable_path=exe, args=['--autoplay-policy=no-user-gesture-required'])
        page = b.new_page(viewport={'width': 900, 'height': 1000})
        page.on('pageerror', lambda e: print('PAGE ERROR', e))
        for v in videos:
            meta = json.load(open(v + '.json'))
            page.goto(f'http://127.0.0.1:{port}/{APP}/index.html?nosw')
            rel = os.path.relpath(os.path.abspath(v), ROOT).replace(os.sep, '/')
            cal_frame = os.environ.get('CALFRAME', 'end')
            o = dict(start=meta['startFrame'], end=meta['endFrame'], ball=meta['ball'], calFrame=cal_frame,
                     taps=meta.get('tapsEnd' if cal_frame == 'end' else 'tapsStart', meta['taps']), motion=os.environ.get('MOTION', 'auto'),
                     settings={'pitchLength': meta['settings']['pitchLength'], 'nearDistance': meta['settings']['nearDistance'], 'calMode': 'markers', 'slowmo': '1'},
                     playReview=True)
            r = page.evaluate('([u, o]) => PlumbTest.run(u, o)', [f'/{rel}', o])
            if os.environ.get('DBG'): print('DBG', json.dumps(page.evaluate('({n: PlumbState.points.length, first: PlumbState.points[0], b: PlumbState.result.bounce, imp: PlumbState.result.impactPoint, speed: PlumbState.result.speedKmh, method: PlumbState.result.method, s: PlumbState.settingsUsed})')))
            t = meta['truth']
            good = r['decision'] == t['decision']
            ok += good
            if r.get('failed'): print('FAILED', v, r); continue
            rows.append((os.path.basename(v) + (' (moving)' if r['motionUsed'] else ''), t['decision'], r['decision'], r['fps'], r['points'], r['method'],
                         f"{r['speedKmh']:.1f}", f"{t['speedKmh']:.1f}", json.dumps({k: round(x, 2) for k, x in r['conf'].items()})))
            page.screenshot(path=v + '.result.png', full_page=True)
        b.close()
    httpd.shutdown()
    print(f"{'video':19} {'truth':14} {'plumb':14} fps  pts method  speed  true   confidence")
    for row in rows: print(f"{row[0]:19} {row[1]:14} {row[2]:14} {row[3]:<4} {row[4]:<4} {row[5]:7} {row[6]:6} {row[7]:6} {row[8]}")
    print(f'\n{ok}/{len(videos)} decisions match the truth')
    return ok == len(videos)

if __name__ == '__main__':
    sys.exit(0 if main(sys.argv[1:]) else 1)
