# kit/ - the shared drawn-screen component

Every one of our head-unit apps draws its screen with this kit, not with BMW's list menus.

| Part | From | Licence |
|---|---|---|
| `runtime/` | [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) `kit/runtime`, **unchanged** (without `locales/`) | MIT (`LICENSE`) |
| `tools/hu-stub.js`, `tools/preview.js`, `tools/kit_harness.js`, `tools/emu.js`, `emu/web/` | the same repository's PC tools; two small patches, applied by `scripts/kit_sync.py` | MIT |
| `ours/` | ours: the parts our pages are made of (`page.js`), long text in pages (`textpage.js`) | GPL-3.0 |

Commit: `ae2776251708a2aa32d6a78d62c9c619931f39ba` (2026-12-19); `diag.js`, `condition.js`, `i18n.js` from `c54e9009ea4962d6dc0abc8b695da93594d66a8a` (2026-12-22: sleep-guard fix #348, "undefined" fix #353)

## Why this kit

It is what M Vitals, Redline, Fault Scanner and the other idrive7-apps run, and they already work in the X5:

- **GPU frames.** Each frame is a short list of draw commands (`record.js`). mgu-render (the Store's renderer) or
  idrive7-renderd draws it at screen rate. Without a renderer the same frame goes to the HMI as a picture.
- **The iDrive controller is held directly** (mgu-inputgate). Turn moves along the tabs, the page's buttons and
  the bar; press presses; push left goes back.
- **Settings are drawn lists** (`sheet.js`) with toggles and short value lists, plus Stop all and Settings
  history. BMW's long drop-down rows that broke the rotary are not used.
- **Nothing is dragged.** Every change is a press. The old Cluster+ editor's drags and fast turns made
  mgu-render take the picture away.

## Using it in an app

`app.json`: `"runtime": "kit"`, a `"kind": "canvas"` screen with bar buttons (`BTN_SETTINGS` opens the drawn
settings), and the settings `theme`, `layout`, `renderer` if wanted. `scripts/mgu_build.py` then copies `kit/runtime` and
`kit/ours` to `source/javascript/kit` and adds the controller interface.

```js
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');           // panel, button, segment, chip, stat, bar, frame ...
const P = require('./kit/ours/page');        // status, tiles, actions, note
mgu.run({ async start(ctx) {
    ctx.loop('MAIN', 4, async () => {
        const t = ctx.theme(), cv = ctx.canvas(1600, 520).clear(t.bg);
        P.status(cv, t, 24, P.TOP, 1552, 176, { title: 'Status', state: 'Ready' });
        P.actions(cv, t, 24, 350, 1552, 64, [{ label: 'Do it', run: () => {}, primary: true }]);
        G.frame(cv, t, ['Page'], 0);
        await ctx.ui.image('MAIN_GFX', cv);
    });
} });
```

`cv.target(x, y, w, h, run, key)` (or `G.button`) makes anything a button for both touch and the knob.

## Seeing it on a PC

```sh
python3 scripts/mgu_build.py --stub-sdk start_stop
node kit/tools/emu.js start_stop          # http://localhost:8077: the car's own draw engine (WebAssembly)
```

## Keeping it up to date

```sh
python3 scripts/kit_sync.py upstream ../idrive7-apps     # refresh from upstream, our patches applied again
python3 scripts/kit_sync.py copy ../cluster-plus-tuned   # into another of our repos
```
