"""Clicks through the real screens like a user would (headless Chrome).
    python3 tests/ui_flow.py tests/videos/d9.webm
"""
import json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from e2e_browser import serve, APP
from playwright.sync_api import sync_playwright

v = sys.argv[1]; meta = json.load(open(v + '.json'))
httpd = serve(); port = httpd.server_address[1]
shots = os.path.splitext(v)[0]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome' if os.path.exists('/usr/bin/google-chrome') else None)
    page = b.new_page(viewport={'width': 412, 'height': 900}, device_scale_factor=2, has_touch=True)
    errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'http://127.0.0.1:{port}/{APP}/index.html?nosw')
    # settings
    page.click('#btn-settings')
    page.fill('input[name=pitchLength]', str(meta['settings']['pitchLength']))
    page.fill('input[name=nearDistance]', str(meta['settings']['nearDistance']))
    page.click('#settings-form button[type=submit]')
    # open video
    page.set_input_files('#file-input', v)
    page.wait_for_selector('#s-trim.active'); page.wait_for_function("document.getElementById('fps-label').textContent.includes('fps')")
    print('trim:', page.inner_text('#fps-label'))
    def go(frame):
        page.evaluate(f"(()=>{{const s=document.getElementById('scrub'); s.value={frame}; s.dispatchEvent(new Event('input'));}})()")
        page.wait_for_timeout(250)
    go(meta['startFrame']); page.click('#btn-set-start')
    go(meta['endFrame']); page.click('#btn-set-end')
    print('trim label:', page.inner_text('#trim-label'))
    page.click('#btn-trim-next'); page.wait_for_selector('#s-cal.active'); page.wait_for_timeout(300)
    def tap(canvas, xy):
        box = page.locator(canvas).bounding_box()
        vw = page.evaluate("document.getElementById('video').videoWidth")
        x = box['x'] + xy[0] * box['width'] / vw; y = box['y'] + xy[1] * box['width'] / vw
        page.mouse.move(x, y); page.mouse.down(); page.mouse.move(x + 0.5, y + 0.5); page.mouse.move(x, y); page.mouse.up()
        page.wait_for_timeout(120)
    for k in ['farL', 'farR', 'nearR', 'nearL', 'top']: tap('#stage-cal', meta['taps'][k])
    print('cal:', page.inner_text('#cal-prompt'))
    page.screenshot(path=shots + '.ui-cal.png')
    page.click('#btn-cal-next'); page.wait_for_selector('#s-ball.active'); page.wait_for_timeout(300)
    tap('#stage-ball', meta['ball'])
    page.click('#btn-track'); page.wait_for_selector('#s-events.active', timeout=60000); page.wait_for_timeout(400)
    print('events:', page.inner_text('#ev-bounce-l'), '/', page.inner_text('#ev-impact-l'))
    page.screenshot(path=shots + '.ui-events.png')
    page.click('#btn-analyse'); page.wait_for_selector('#s-result.active')
    page.wait_for_function("!document.getElementById('result-panel').textContent.includes('calculating')", timeout=60000)
    page.wait_for_timeout(9000)  # let the review animation finish
    print('result:', page.inner_text('#result-panel').split('\n')[0], '| truth:', meta['truth']['decision'])
    page.screenshot(path=shots + '.ui-result.png', full_page=True)
    page.click('#btn-agree'); page.click('#btn-stats') if False else None
    dbg = page.evaluate('({n: PlumbState.points.length, first: PlumbState.points[0], b: PlumbState.result.bounce, imp: PlumbState.result.impactPoint, speed: PlumbState.result.speedKmh, method: PlumbState.result.method, s: PlumbState.settingsUsed})')
    print('DBG', json.dumps(dbg))
    got = page.evaluate('PlumbState.taps')
    for k in meta['taps']: print('tap', k, 'wanted', [round(x,1) for x in meta['taps'][k]], 'got', [round(x,1) for x in got[k]])
    print('errors:', errors or 'none')
    b.close()
httpd.shutdown()
