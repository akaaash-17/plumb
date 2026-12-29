"""Clicks through the real screens like a user would (headless Chrome, phone-sized).
    python3 tests/ui_flow.py tests/videos/m9.webm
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
    page = b.new_page(viewport={'width': 412, 'height': 915}, device_scale_factor=2, has_touch=True)
    errors = []; page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(f'http://127.0.0.1:{port}/{APP}/index.html?nosw')
    page.screenshot(path=shots + '.ui-home.png')
    page.click('#btn-settings')
    page.fill('input[name=pitchLength]', str(meta['settings']['pitchLength']))
    page.click('#settings-form button[type=submit]')
    page.set_input_files('#file-input', v)
    # The app now starts the automatic search; this test walks the manual path.
    page.wait_for_selector('#s-find.active'); page.click('#btn-find-manual')
    page.wait_for_selector('#s-trim.active'); page.wait_for_function("document.getElementById('fps-label').textContent.includes('fps')")
    page.wait_for_function("document.querySelectorAll('#filmstrip img').length >= 10", timeout=30000)
    def go(frame):
        page.evaluate(f"(()=>{{const s=document.getElementById('scrub'); s.value={frame}; s.dispatchEvent(new Event('input'));}})()")
        page.wait_for_timeout(250)
    go(meta['startFrame']); page.click('#btn-set-start')
    go(meta['endFrame']); page.click('#btn-set-end')
    page.screenshot(path=shots + '.ui-trim.png')
    page.click('#btn-trim-next'); page.wait_for_selector('#s-cal.active'); page.wait_for_timeout(300)
    page.click('#mode-seg button[data-mode=markers]'); page.fill('#in-near', str(meta['settings']['nearDistance']))
    def tap(canvas, xy):
        box = page.locator(canvas).bounding_box()
        vw = page.evaluate("document.getElementById('video').videoWidth")
        x = box['x'] + xy[0] * box['width'] / vw; y = box['y'] + xy[1] * box['width'] / vw
        page.mouse.move(x, y); page.mouse.down(); page.mouse.up()
        page.wait_for_timeout(120)
    taps = meta['tapsEnd']
    for k in ['farL', 'farR', 'nearR', 'nearL', 'top']: tap('#stage-cal', taps[k])
    page.screenshot(path=shots + '.ui-cal.png')
    page.click('#btn-cal-next'); page.wait_for_selector('#s-ball.active'); page.wait_for_timeout(300)
    tap('#stage-ball', meta['ball'])
    page.click('#btn-track'); page.wait_for_selector('#s-events.active', timeout=120000); page.wait_for_timeout(400)
    page.screenshot(path=shots + '.ui-events.png')
    page.click('#btn-analyse'); page.wait_for_selector('#s-result.active')
    page.wait_for_function("document.querySelector('.ring b') && !document.querySelector('.ring b').textContent.includes('…')", timeout=60000)
    page.wait_for_timeout(9000)
    page.screenshot(path=shots + '.ui-result.png')
    d = page.evaluate("({decision: PlumbState.result.decision, speed: PlumbState.result.speedKmh, moving: PlumbState.motionUsed, method: PlumbState.result.method})")
    print('result:', d, '| truth:', meta['truth']['decision'], f"{meta['truth']['speedKmh']:.1f} km/h")
    page.click('#btn-agree'); page.click('#btn-new'); page.wait_for_selector('#s-home.active'); page.wait_for_timeout(300)
    page.screenshot(path=shots + '.ui-home2.png')
    print('back button invisible on home:', page.evaluate("getComputedStyle(document.getElementById('btn-back')).visibility") == 'hidden')
    print('errors:', errors or 'none')
    b.close()
httpd.shutdown()
