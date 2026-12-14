# WEBCALC: a web browser for the TI-84 Plus CE over USB

The calculator runs a native app (C, CE toolchain) that shows up to a computer as a USB serial port.
A page you host on Firebase talks to it from Chrome or Edge using Web Serial, does the networking,
turns pages into 39-column text and sends them down the cable. The calculator draws the screen and handles the keys.

    TI-84 CE  <--USB serial-->  Chrome/Edge tab (your Firebase page)  --->  internet
                                          |
                                          +--> Cloud Function proxy (any website, Wolfram key stays secret)

A computer has to be in the loop. The calculator has no network hardware, so there is no way around that.

## Read this before you start

* **OS version decides everything.** Native programs only run on OS 5.3 or lower, or with the arTIfiCE jailbreak on 5.5.1 to 5.8.4.
  OS 5.8.5 (April 2026) patched arTIfiCE, and as of the last post I found nobody had a replacement. If your calculator is on 5.8.5, this will not launch. Check 2nd + MEM > About first. Do not update.
* **Not tested on a real calculator.** The app compiles clean, its screens were rendered on a desktop and checked, the bridge has 24 automated tests,
  and the page was exercised in headless Chrome with a fake serial port. The USB device-mode handshake between the calculator and Web Serial has not been tried on hardware. If Chrome's port list stays empty, see Troubleshooting.
* **Exams.** SAT and AP ban devices that can reach the internet. Take this off before any exam. Do not carry the app into one.
* **Cost.** Hosting and the math/Wikipedia/weather/dictionary/Hacker News features are free. Arbitrary websites, web search, NPR and Wolfram|Alpha go through a Cloud Function, which needs Firebase's pay-as-you-go (Blaze) plan. Personal use stays inside the free quota, but Google still wants a card on file. Set a budget alert.

## What works without the proxy (Spark plan, free)

Wikipedia, Hacker News headlines, weather (Open-Meteo), dictionary, and the math solver (math.js runs in the page, no key).
Bookmarks and history are stored in that browser.

## What needs the proxy (Blaze)

Typing any address, following links out of Hacker News, web search (DuckDuckGo HTML), NPR text news, Wolfram|Alpha short answers.

## Setup

### 1. Firebase project (5 minutes)
1. Create a project at console.firebase.google.com. Note its ID.
2. `npm install -g firebase-tools`, then `firebase login`.
3. Edit `site/.firebaserc` and put your project ID in.

### 2. Deploy the page
    cd site
    firebase deploy --only hosting
Your page is at `https://YOUR-ID.web.app`.

### 3. (Optional) turn on the proxy
Upgrade the project to Blaze in the console, then:

    cd site/functions && npm install && cd ..
    firebase functions:secrets:set ACCESS_KEY      # make up a long random string
    firebase functions:secrets:set WOLFRAM_APPID   # from developer.wolframalpha.com (free: 2,000 calls a month). Type any word if you skip Wolfram.
    firebase deploy

Open your page, paste the ACCESS_KEY into the Access key box (saved in that browser only). The Proxy line should say "on".
The key stops strangers from using your function. The proxy also refuses private and internal addresses, caps pages at 1.5 MB, 8 seconds, and re-checks every redirect.

### 4. Build the calculator app
Install the CE toolchain (github.com/CE-Programming/toolchain, v15 or newer), then:

    cd calculator
    make BRIDGE=YOUR-ID.web.app

`bin/WEBCALC.8xp` is the result. `BRIDGE` is only the text on the connect screen. A prebuilt `WEBCALC-placeholder-host.8xp` is included, but its connect screen says "your-project.web.app".
Send the file to the calculator with TI Connect CE.

### 5. Use it
1. Run the app (arTIfiCE or an OS that allows native programs).
2. Plug the calculator into your computer. In Chrome or Edge open your page, click Connect, pick the calculator.
3. The calculator switches from the connect screen to the home grid.

## Keys

| Where | Key | Does |
|---|---|---|
| Home | arrows, Enter | move, open the tile |
| Home | Y= / Window / Zoom / Trace | address bar / history / bookmarks / about |
| Page | Up, Down | move between links (scrolls at the edge) |
| Page | Right or Enter | follow link |
| Page | Left or Window | back |
| Page | + / - | page down / up |
| Page | Y= / Zoom / Trace | type an address / bookmark / reload |
| Page | Graph or Clear | home |
| Typing | arrows + Enter | on-screen keyboard (abc, ABC, symbols) |
| Typing | digit keys, + - * / ^ ( ) . , | type directly |
| Typing | Alpha, then a key | that key's blue letter. 2nd then Alpha locks |
| Typing | Y= / Window / Zoom / Trace / Graph | next layer / space / delete / clear / go |

Searching does not need a URL: anything that does not look like an address is searched.

## Troubleshooting
* **Chrome's port list is empty.** Make sure the app is running first, and use a data cable. On Windows 10 and up the generic CDC driver should bind by itself. If not, check Device Manager for an unknown device. The calculator's own USB stack is the part most likely to need tuning on hardware; the connect screen shows "USB linked" once the cable negotiates.
* **"Needs the proxy".** You tried something from the proxy list without deploying it, or the access key box is empty or wrong.
* **Page garbled or slow.** The link is 115200 baud with USB flow control; large pages take a few seconds. The calculator keeps up to 300 lines and 200 links per page.
* **Calculator shows "Timed out".** The tab closed or the browser throttled it. Keep the tab in the foreground, or its own window.

## Tests
    cd site && node --test test/*.test.js     # 24 tests: bridge protocol, HTML wrapping, proxy guards, handlers
    NODE_PATH=$(npm root -g) node test/e2e.js  # needs playwright; loads the page under the real CSP with a fake serial port

## Layout
    calculator/src/main.c   USB (srldrvce device mode), keys, tx/rx queues
    calculator/src/ui.c     all screens; ui.h documents protocol v1
    site/public/            the page: bridge.js (protocol, HTML to text, presets), app.js (Web Serial), vendor/math.js (math.js 12.4.3, Apache-2.0)
    site/functions/         guard.js (SSRF checks), handlers.js, index.js
    The older Wi-Fi hardware plan (XIAO ESP32 insert) is in the first kit and does not need a computer.
