# start-stop-off

Four small apps for the BMW iDrive 7 head unit (MGU), installed from the
[MGU Store](https://github.com/robertnisipeanu/mgu-store). Made for an X5 xDrive45e (G05); each app's section says what
has been tried in the car.

![Our apps](docs/images/our-apps.png)

| | App | What it does | Latest |
|---|---|---|---|
| <img src="apps/start_stop/icon.png" width="48"> | [**Start/Stop Off**](#startstop-off) | Auto start/stop off with one press, back to normal with another | [0.3.2](https://github.com/str8spir/start-stop-off/releases/tag/start_stop%400.3.2) |
| <img src="apps/ride_height/icon.png" width="48"> | [**Ride Height**](#ride-height) | The air suspension's five levels from the head unit, with live corner heights | [0.7.1](https://github.com/str8spir/start-stop-off/releases/tag/ride_height%400.7.1) |
| <img src="apps/display_bright/icon.png" width="48"> | [**Display Brightness**](#display-brightness) | Keeps the head-unit screen bright by day behind tinted windows | [0.5.1](https://github.com/str8spir/start-stop-off/releases/tag/display_bright%400.5.1) |
| <img src="apps/cabin_light/icon.png" width="48"> | [**Cabin Light**](#cabin-light) | One solid colour on all ambient lights, and one for each driving mode | [0.2.3](https://github.com/str8spir/start-stop-off/releases/tag/cabin_light%400.2.3) |

All four use the same drawn screen as M Vitals and Redline and have **Stop all** in their settings. None of them
changes anything in the car until you switch it on: Start/Stop Off and Ride Height with **Send commands**, Display
Brightness with **Day boost**, Cabin Light by picking a colour. Until then they only read. Our other apps:
[Maps on cluster (fast)](https://github.com/str8spir/fast-maps-cluster) and
[Cluster+ (tuned) and HUD ramp](https://github.com/str8spir/cluster-plus-tuned).

- [Install](#install)
- [Start/Stop Off](#startstop-off) · [Ride Height](#ride-height) · [Display Brightness](#display-brightness) · [Cabin Light](#cabin-light)
- [The drawn screen](#the-drawn-screen) · [Build and release](#build-and-release) · [Credits and licence](#credits-and-licence)

## Install

The car needs root SSH ([cauliflowermossgrape/idrive7-8-ssh-root](https://github.com/cauliflowermossgrape/idrive7-8-ssh-root))
and the MGU Store ([robertnisipeanu/mgu-store](https://github.com/robertnisipeanu/mgu-store)).

1. In the Store, add a source: **GitHub**, `str8spir/start-stop-off`, channel **Releases**.
2. Install the apps you want. They start with the head unit; open them from the apps menu.
3. When you're ready, open the app's **Settings** tab and switch on **Send commands** (Start/Stop Off, Ride Height)
   or **Day boost** (Display Brightness).

Use at your own risk: these apps send diagnostic requests to the car's control units.

## Start/Stop Off

![Start/Stop Off 0.3.0](docs/images/start-stop-0.3.0.png)

Switches the engine's **auto start/stop (MSA) off with one press**, and back to normal with another, without having
to be in Sport. **Switch start/stop off at every start** (setting, off by default) does it once per drive, a few
seconds after the car is ready to drive. Pressing Back to normal stops it until the next drive.

**In the car so far (X5 xDrive45e, 0.2.0):** the engine unit (index `0F2020`) refused the start/stop status read, so
the Off button had nothing to switch, and Battery Control did not start the engine in P. 0.2.1 asks again in the
extended session; there is no car result for that yet.

### What it sends

BMW's own engine-unit job **MSA2_DEAK** (DME, diagnostic address `0x12`, DID `0x5F8E`), from BMW's SGBD for the
B38 / B48 / B58 engine units (`dme_bx8`, `dme_bx80`–`82`), over the head unit's own diagnostic link (the same
link Live Adjustments and xDrive off use):

| Button | Request | Effect |
|---|---|---|
| Read status | `22 5F8E` (and `22 F150`, the unit's SGBD index) | read only: 1 = start/stop off, 0 = normal |
| Switch auto start/stop off | `2E 5F8E 07` | off **until the ignition is switched off** (BMW: "bis die Zündung neu eingeschaltet wird") |
| Back to normal | `2E 5F8E 00` | start/stop handed back to the car at once |

`2E 5F8E 08` is BMW's *permanent* version (only allowed under 250 km). The app **never** sends it: the code only
lets `00` and `07` through, and a test checks that.

Off is sent only when the app is armed, the engine unit answered the status read, and the car is stationary, and
it needs a second press within 6 s. Back to normal works at any speed. If the unit answers "not in this session"
(NRC `7E` / `7F`), the app opens the extended session (`10 03`) and sends once more. It never tries security access
(`27`). After every write it reads `5F8E` back and says whether the unit really took it.

**Switch start/stop off at every start** (setting, off by default): once per drive, a few seconds after the car is
ready to drive, it reads `5F8E` and sends Off if it is normal. Pressing Back to normal stops it until the next drive.

### Plug-in hybrids (X5 xDrive45e, 330e ...)

There is no start/stop button on these cars, and the engine stopping is mostly the **hybrid system** choosing to
drive on electricity, not classic start/stop. So `5F8E` may keep the engine running at a stop once it is already
running, but it will **not** force the engine on in Hybrid or Electric. Whether it does anything at all on a given
car is measured, not assumed: the read-back and the engine state on the screen show it.

For that reason the app also has two driving-mode buttons, sent the way the car's own menu does (no diagnostic job;
the same request as cauliflowermossgrape's eDrive "Battery Control at every start"):

- **Battery Control mode**: keeps the engine running far more (it charges the high-voltage battery).
- **Hybrid mode**: the car's default, to go back.

### Keep the engine running (also in P)

Setting **Keep the engine running (also in P)**: *Off* (start/stop only, the default), *Battery Control mode* or
*Sport mode*. With the app armed, at every drive (a few seconds after the car is ready to drive) it switches
start/stop off (`5F8E`) **and** asks the car for that driving mode, the way its own menu does. Switched on during a
drive, it starts at once. **Back to normal** puts the previous driving mode back and stops keeping until the next
drive. If you pick another driving mode yourself, the app leaves it alone for that drive.

What to expect on the 45e:

- **Battery Control** is the best chance in P. The hybrid already runs the engine in P when the battery is very low.
  Battery Control raises the charge target, so the engine should run until it reaches that target (set it high in
  iDrive). After that, the hybrid may switch the engine off again. Still to be measured.
- **Sport** keeps the engine running when standing still in D (owner's report on the 45e), **but not in P**.
- **Start/stop off alone** (Off here) may not keep the engine running in P on a plug-in hybrid.
- **No setting can stop the car's own safety shutdowns**, such as switching off when you open the driver's door
  without the seat belt fastened. The app does not touch those.

### Testing it parked (first time)

1. Ready to drive, in P, parking brake on. Open the app: **Read status** should show *Normal* and a DME index.
   If it says *Not available*, the engine unit has no `5F8E` and nothing will ever be written.
2. Settings → **Send commands** on.
3. Driving mode **Sport** so the engine runs. Press **Switch auto start/stop off** twice. The status should say *OFF*.
4. Switch back to **Hybrid** in P and watch the engine (and the app's engine field) for a minute.
5. **Back to normal**, or switch the car off and on: either brings start/stop back.

Risks: a diagnostic write to the engine unit. The worst expected results are no effect, or an information entry
in the engine unit's fault memory ("MSA deactivated by diagnosis"). It ends at the next ignition cycle by design.
Use at your own risk.

## Ride Height

![Ride Height 0.5.0](docs/images/ride-height-0.5.0.png)

Talks to the air suspension through the head unit's own level control (`de.bmw.chassis.LevelControl`, the way the
car's menu does) and reads the air suspension unit (VDP, 0x76) for the four corner heights, live (22 DC05: mm from
Normal, + = lower).

- **Level buttons 1 to 5**: 1 Loading, 2 Sport, 3 Normal, 4 Raised, 5 Off-road, plus Cancel. **Not
  reliable yet (0.5.1, X5 xDrive45e):** some buttons work, some go the other way, and some change the car's level
  indicator without moving the car.
- Guards: disarmed until **Send commands** is on, only while stationary (3 km/h or less), a second press within 6 s,
  and Normal by itself once the car moves after another level. **Keep clear of the wheels while the car moves.**
- **Low / Normal / High (DC11)** send BMW's own diagnostic job instead (2E DC11). The X5 xDrive45e's unit rejected it
  in the car.
- **Full text** tab: everything the app reads, in pages, plus a recorder, so one photo shows a whole page.
- **Phone** tab (0.6.0): with Settings > **Phone page** on, the car screen shows a QR code. A phone on the car's Wi-Fi
  (wireless Android Auto / CarPlay or the car's hotspot) opens a page with the level, the four heights and the five
  level buttons; a level needs a 1.5 s hold and every guard above still applies. Only the car's Wi-Fi can connect
  (TCP 9874, one of the ports BMW's firewall leaves open there, per
  [nhocleopro/hud-widgets](https://github.com/nhocleopro/hud-widgets)' measurements), each code has its own random
  token, and nothing works over the internet or once the car is asleep.

  <img src="docs/images/ride-height-phone-0.6.0.png" width="260"> <img src="docs/images/ride-height-phone-tab-0.6.0.png" width="560">

Identifiers from BMW's VDP_G11 SGBD via [emdzej/ediabasx-docs-sgbd](https://github.com/emdzej/ediabasx-docs-sgbd);
the unit's address from [idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps)' ECU map.

## Display Brightness

![Display Brightness 0.3.0](docs/images/display-bright-0.3.0.png)

For cars whose screens dim too much by day behind
smoked windows. The head-unit screen takes its brightness from the cluster's light sensor (DSTN_LCD_LUM), which
the tint fools. **Day boost** (off by default; Auto = by day from the car's own day / night signal, or Always)
raises the dark end of the screen's dimming curve to a chosen **Day level** with BMW's own job
STEUERN_CID_CODIERDATEN (2E 4010 at 0x63). That changes the curve **in RAM only**: every head-unit restart brings
the coding back, and the app writes the car's own curve back at night, on Off and when it stops. It also shows,
read-only, what the screen is told (22 4024), its own lux sensor (22 400A) and the curve (22 4010), live.
Identifiers from BMW's HU_MGU SGBD via [emdzej/ediabasx-docs-sgbd](https://github.com/emdzej/ediabasx-docs-sgbd).
The cluster isn't covered yet: its **Cluster** page (0.4.0) is a read-only hunt for a live cluster control (coding
blocks 3000 / 3005, a scan of 40xx / D5xx / 30xx / DAxx-DBxx at 0x60, and a watch that marks what changes).
The known one-time coding fix (BimmerCode, KOMBI DIM_TAG_NACHT_LICHT_EIN_ENABLE = aktiv, DIM_DTN 7F; HU
DIM_CURVE_X2 00 00) is from [this bimmerpost thread](https://g05.bimmerpost.com/beta/showthread?p=28546502).

## Cabin Light

![Cabin Light 0.2.0](docs/images/cabin-light-0.2.0.png)

One **solid colour** on all the car's ambient lights, and a colour of its own for **Electric**, **Hybrid** and
**Sport**. No fades or animations. Works in the car (X5 45e, 2026-12-22): the
strips, and after learning the small overhead lights too.

- **Always** is the colour for every mode that has none of its own. Each profile can also stay on the **car's own colour**.
- 14 colours, a finer **shade** with - / +, and **brightness** with - / + in 5 % steps. Settings has the brightness at night (half by default).
- Picking a colour for a mode you are not in shows it for 5 seconds, then the current one comes back.
- With a door open the footwells go back to the car, so its white entry light shows. Locked and left: all lights go
  back to the car and nothing is sent, so it can sleep.
- Battery Control uses Hybrid's colour; Comfort, Eco Pro and Adaptive use Always.

### The small lights next to the reading lamps

![Overhead](docs/images/cabin-light-overhead-0.2.0.png)

They take no exact colour from the head unit, but they follow the colour picked in BMW's own ambient light menu
([seen by a G05 owner](https://g05.bimmerpost.com/forums/showthread/1834400/x5-what-are-these-lights)). So the app also sets the
BMW menu colour closest to yours, while the other lights show your exact one.

- **Learn BMW's colours** (Overhead tab, once, about a minute, parked with the ambient light on) steps through BMW's
  numbered colours and reads each one back from the footwells. Then your own menu colour is put back.
- It is a test too: the **Overhead** and **Details** tabs then say which colours the car took, whether the footwells
  followed, and whether one of the body module's lamp outputs moved (`22 4800`, only read).
- After that the closest one is picked by itself. Or tap a number to choose it for the profile on show. A new colour goes back to the closest.
- Before the colours are learned, picking a colour does not move the small lights.
- **Car's own colour** puts back the colour you had in BMW's menu.
- The reading and cabin lamps themselves are on / off only. The **Details** tab lists what the car reports.

**What it sends:** `2E DA5E` / `2E E3D1` to the body module (0x40): colour and brightness for 60 seconds, renewed while
on. Nothing is coded: when the app stops, the car's own colour is back within a minute. It reads the light list with
`22 DA5F` / `22 E3D1`. For the overhead lights it sets the menu colour as BMW's menu does (`ambientLightInteriorColour`); that
one stays until it is changed again. Use one lighting app at a time: it waits while IterioDev's Comfort tool has its ambient colour on, but it
can't see [Ambient config](https://github.com/cauliflowermossgrape/idrive7-apps), so uninstall that one or set it to the original colour.

## The drawn screen

Every app here draws its own screen, like M Vitals and Redline: status, live values and buttons on one page, with
**Settings** as a tab at the top (switches, short value lists, Stop all, settings history).

![Settings](docs/images/start-stop-settings-0.3.0.png)

- It is drawn by the Store's renderer (mgu-render), or by the GPU renderer that M Vitals installs. Without one, the
  page shows as a picture in the head unit's own screen, with the main buttons in BMW's button bar under it.
- The controller is held directly when the controller gate (`mgu-inputgate`, installed with M Vitals) is there.
- Settings → **Renderer → Software** is the fallback if the drawn page ever misbehaves.

The drawing engine is the [idrive7-apps kit](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT), shared by
all our apps: see [kit/UPSTREAM.md](kit/UPSTREAM.md).

## Build and release

```sh
python3 scripts/mgu_build.py --stub-sdk start_stop   # build (dist/start_stop@<version>.tgz)
node test/start_stop_tests.js                         # tests (also ride_height_tests.js, display_bright_tests.js, cabin_light_tests.js)
node kit/tools/emu.js start_stop                      # see the screen on a PC: http://localhost:8077
```

To release: bump `version` in `apps/<app>/app.json`, add the notes (`docs/releases/<version>.md` for start_stop,
`docs/releases/<app>/<version>.md` for the others, in the shape of
[docs/RELEASE_NOTES.md](docs/RELEASE_NOTES.md)), push, then run the **Release** workflow (Actions → Release → Run
workflow, pick the app). It publishes `<app>@<version>` with the `.tgz`.

App icons: the SVG sources are in [docs/icons](docs/icons) (140x140, white line glyph, one accent colour from the
[design language](https://github.com/str8spir/cluster-plus-tuned/blob/main/docs/DESIGN_LANGUAGE.md)); each app's
`icon.png` is rendered from them.

## Credits and licence

GPL-3.0 (see LICENSE).

- Drawn screens, settings, controller and the PC emulator (`kit/`): the
  [idrive7-apps kit](https://github.com/cauliflowermossgrape/idrive7-apps) by cauliflowermossgrape (MIT).
- Builder (`scripts/`): from [Cluster+](https://github.com/chyiz/idrive7-cluster-plus)
  by chyiz (GPL-3.0), via [str8spir/cluster-plus-tuned](https://github.com/str8spir/cluster-plus-tuned).
- Diagnostic link and vehicle state (`apps/start_stop/lib/upstream/`), and the Battery Control request: from
  [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT).
- Cabin Light's light driver (`apps/cabin_light/lib/upstream/`): Ambient config from
  [cauliflowermossgrape/idrive7-apps](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT), unchanged.
- The engine unit's job: BMW's SGBD descriptions as published in the EdiabasX SGBD reference
  ([emdzej/ediabasx-docs-sgbd](https://github.com/emdzej/ediabasx-docs-sgbd)).
