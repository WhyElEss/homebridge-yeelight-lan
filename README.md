# Homebridge Yeelight LAN

A [Homebridge](https://homebridge.io) plugin that drives Yeelight lamps over the local network, using the [Yeelight WiFi Light Inter-Operation Specification](https://www.yeelight.com/download/Yeelight_Inter-Operation_Spec.pdf). Lights, colour, colour temperature and Adaptive Lighting, the lamp's own night mode, and an alert switch that flashes a lamp and puts it back exactly as it was.

It is written around one constraint: the lamp's firmware allows **60 commands per minute on a connection** (spec, section 4) and hangs up past that. Some lamps then stay deaf until they are unplugged. Every path here is designed to stay inside that budget.

## Requirements

- Homebridge 2, on Node.js 22, 24 or 26.
- Lamps with **LAN Control** switched on in the Yeelight app (device settings, sometimes called Developer Mode).
- The Homebridge host and the lamps on the same network, with UDP multicast on port 1982 between them. Lamps are found with SSDP and driven over TCP port 55443.

## Install

In the Homebridge UI, open **Plugins**, search for `homebridge-yeelight-lan` and install it. Updates appear on the same page.

From the command line, in the Homebridge storage directory (`/homebridge` in the Docker image):

```bash
npm install homebridge-yeelight-lan
```

On a bare-metal install:

```bash
sudo npm install -g homebridge-yeelight-lan
```

Then add the platform and restart Homebridge.

## Configuration

Everything has a working default. Lamps are found by themselves:

```json
{
  "platform": "YeelightLAN",
  "name": "Yeelight"
}
```

The Homebridge UI renders a settings form for all of it. In full, with the defaults:

```json
{
  "platform": "YeelightLAN",
  "name": "Yeelight",
  "devices": [
    {
      "id": "78cb4e",
      "name": "Entrance Night Light",
      "hidden": false,
      "powerOn": { "brightness": 0, "kelvin": 0 },
      "moonlight": true,
      "alert": { "enabled": false, "hue": 0, "saturation": 100, "brightness": 0 }
    }
  ],
  "connection": {
    "timeout": 2000,
    "connectTimeout": 5000,
    "recoverWithin": 15000,
    "quota": 55,
    "coalesce": 80,
    "keepAlive": 30000,
    "staleAfter": 60000,
    "echoWindow": 4000
  },
  "transitions": { "power": 400, "brightness": 400, "color": 400, "temperature": 400 },
  "multicast": { "interface": "0.0.0.0" }
}
```

A value that is out of range is replaced by its default, and the log says so.

### `devices`

| Key | What it does |
| --- | --- |
| `id` | The lamp's full id (`0x000000001778cb4e`), its last six characters (`78cb4e`), or model and id (`bslamp3-78cb4e`). Case does not matter. The log prints it when a lamp is found. |
| `name` | The name in HomeKit. Defaults to model and id. A rename applies on the next launch. |
| `hidden` | `true` keeps the lamp out of HomeKit and removes it if it was there. |
| `powerOn.brightness` | The brightness a bare On wakes the lamp at — see [Waking a lamp](#waking-a-lamp). `0` leaves it as it was. |
| `powerOn.kelvin` | The white a bare On wakes the lamp at when Adaptive Lighting is not running, 1700–6500. `0` is the last white it knew. |
| `moonlight` | `false` keeps the night-mode switch off this lamp. |
| `alert` | `enabled: true` gives the lamp an alert switch in this colour. A `brightness` of `0` keeps the lamp's own. |

### `connection`

| Key | Default | What it does |
| --- | --- | --- |
| `timeout` | 2000 | How long to wait for a reply before a command counts as lost. Lamps on Wi-Fi answer in 30–240 ms when they are well. |
| `connectTimeout` | 5000 | How long to wait for the TCP handshake. |
| `recoverWithin` | 15000 | How long an unanswered command waits for its lamp to come back before it is sent once more. |
| `quota` | 55 | Commands per minute per lamp. The firmware allows 60. |
| `coalesce` | 80 | Window in which HomeKit writes merge into one command. |
| `keepAlive` | 30000 | TCP keep-alive, so a half-open socket is noticed. |
| `staleAfter` | 60000 | How old the cached state may get before a HomeKit read starts a refresh behind its answer. |
| `echoWindow` | 4000 | How long a value we asked for is recognised as our own when the lamp reports it back. |

## How it behaves

### One command per change

HomeKit writes On, Brightness and ColorTemperature as separate calls in the same instant. They are merged over `coalesce` ms into one desired state, and waking a lamp is a single `set_scene` that carries power, colour and brightness together. On a lit lamp a brightness together with a temperature or colour is a `set_scene` as well. An On for a lamp that is already on costs nothing, as long as the lamp itself said so on a socket that has stayed open since (spec 4.3: the lamp reports every change to every connection).

One command is in flight per lamp. Whatever HomeKit writes meanwhile is merged and goes out as one when the lamp answers. However fast a slider moves, the lamp is never more than one reply behind it, and values the finger has already passed are never sent.

### Reads come from memory

Every HomeKit read is answered from the cache at once. The lamp's announcements and property notifications keep the cache current. A read that finds it older than `staleAfter` starts one background `get_prop` for power and night mode together.

### Whose change is it

The lamp announces every change, ours included. Handing our own echo back to HomeKit pulls a slider out from under a finger that is still moving. So each command records what it claims as it is queued, and a report reaches HomeKit only when it matches nothing asked for within `echoWindow` and no newer value is still waiting. The cache follows the lamp either way.

### Retries, and a lamp that drops off Wi-Fi

A bslamp3 sometimes takes a command, drops off Wi-Fi without carrying it out, and rejoins 6–8 s later. An unanswered command therefore keeps knocking with fresh connections until the lamp answers or `recoverWithin` runs out, and is then sent **once more**, on the new connection. Connecting costs nothing against the quota. A command is never written twice to the same socket. A dead socket is torn down with a reset, so the kernel does not retransmit an old command after a new one has landed.

A **refusal** from the lamp (an `error` reply, spec 4.2) is different: the link works, and the same command would be refused again. It is neither retried nor allowed to cost the lamp its connection.

Adaptive Lighting's nudges and background reads get one attempt and no recovery window, so they never hold a lamp's queue while HomeKit waits behind them.

An On or Off the lamp missed is kept for 30 minutes and sent again the moment the lamp answers anything. A newer write from HomeKit, or the lamp reporting a power change of its own, replaces it.

### Finding a lamp that moved

Lamps are rebuilt from the accessory cache the moment Homebridge starts, at the address they were last seen at, and are then read for their real state. Announcements move a lamp to a new DHCP lease, and the new address is saved with the accessory. A lamp that cannot be reached triggers a multicast search and, at most every two minutes, a search sent to each address of the local network in turn. Some lamps ignore multicast searches but answer one sent to their own address.

### Sliders and the home hub

The home hub sometimes holds a whole brightness drag back and sends it in one burst, a few ms apart and out of order. Writes less than 100 ms apart count as one burst. The value kept is the one furthest from where the lamp started, in the direction the values went, and the last one when they went both ways. That rule was right in every burst whose real end was known. HomeKit is told the kept value once the burst is over. The curve temperatures Adaptive Lighting computed for the dropped values are dropped with them.

A write that would wake the lamp, arriving within 2 s of HomeKit switching it off, is the tail of the same gesture and does not wake it. An explicit On ends that window. A brightness of 0 switches the lamp off. The firmware has no zero.

### Waking a lamp

A bare On — a tap, a widget, Siri — wakes a lamp where it was left, unless it has been told otherwise:

- with Adaptive Lighting running, it wakes on the curve;
- otherwise, with `powerOn` set, it wakes white at `powerOn.kelvin` (or the last white it knew) and at `powerOn.brightness`.

All of it rides in the one `set_scene` that switches the lamp on, and HomeKit is told the values the lamp woke at. A scene that carries its own brightness or colour is left alone.

Adaptive Lighting never switches a lamp on. Its temperature changes reach a lamp that is off only as the temperature to wake at, including the one HAP-NodeJS writes when it restores the schedule after a restart of the bridge.

### Night mode

Many Yeelight lamps have a night light: the lamp at its dimmest, in a fixed warm amber that no brightness and temperature reproduce. Each lamp is asked once whether it has one. The firmware reports it through `active_mode` or, on bedside lamps, `nl_br`. A lamp that has it gets a **Moonlight** switch.

- On: one `set_power` with mode 5. The brightness the lamp was lit at is kept with the accessory.
- Off: back to that brightness and to the temperature, or colour, it was at, via `set_ct_abx`/`set_hsv` and `set_bright`. Those commands are verified to end the mode on a bslamp3; `set_scene` is not, so it is not used here. A lamp that was off before the mode goes back to off.
- Adaptive Lighting's nudges would end the mode within a minute. They are held back while it is on and kept, so the way out lands on the curve where it stands then. A deliberate brightness, temperature or colour change ends the mode and takes the switch down with it.
- The lamp is the authority. A mode ended by the Yeelight app or the lamp's own button takes the switch down within a second. The mode belongs to a lit lamp, so switching the lamp off clears the switch.
- The mode survives a restart of the bridge.

### Alert

A lamp with `alert.enabled` gets an **Alert** switch, for automations like "make the lamp red while the front door is open". On takes the lamp to the alert colour. Off puts back exactly what was there before: colour or temperature, brightness, night mode, power, and Adaptive Lighting.

- The state that comes back is the one from **before the batch** the alert arrived in. A home hub sends an automation as one burst, and a door automation may switch a lamp's Adaptive Lighting off a few ms before the alert. Writes less than 100 ms apart are one batch, and everything in it is undone.
- Adaptive Lighting is never written to. Writing Hue, Saturation or ColorTemperature over HomeKit is what switches it off, so the lamp is driven over its own protocol and HomeKit is only told the values. If the hub's batch did switch Adaptive Lighting off, its schedule is put back the way HAP-NodeJS installs one the hub sends.
- The alert is saved with the accessory. A bridge restart while the door is open still restores the lamp when the door closes.
- A restore that does not reach the lamp is kept for 30 minutes and sent the moment the lamp answers. A newer HomeKit write to the lamp replaces it.

Cost on the wire: one command to flash, one to restore — two if the lamp was off, or if an alert brightness is set.

### The accessory

Each lamp is one accessory: the light as its primary service, with the Moonlight and Alert switches beside it as Switch services told apart by subtype. The Home app groups them into one tile by default. **Show as separate tiles** in the accessory's settings splits them. Each switch carries a `ConfiguredName`, written only when it has none, so a rename in the Home app sticks.

## Architecture

```
index.js              registers the platform
lib/config.js         checks and fills in the platform block
lib/discovery.js      SSDP: search, sweep, parsing announcements
lib/platform.js       one Lamp + one accessory per lamp; saves what lamps learn
lib/accessory.js      HAP: services, handlers, Adaptive Lighting controller
lib/lamp/lamp.js      the lamp: cache, coalescing, echo, power intents
lib/lamp/planner.js   pure: desired state + cache -> commands
lib/lamp/bursts.js    the hub's brightness bursts
lib/lamp/night.js     night mode
lib/lamp/alert.js     the alert and its restore
lib/wire/connection.js  one TCP connection: framing, replies, reset
lib/wire/commander.js   queue, quota, retry and recovery
```

The `Lamp` knows nothing about HAP. The accessory layer calls its `write*` methods and listens to its `update` events. HomeKit is only ever told values with `updateValue`.

## Development

There are no runtime dependencies. The checks run on Node 22, 24 and 26, and GitHub Actions runs them on all three for every push:

```bash
npm ci
npm run check
```

`check` type-checks the JavaScript (JSDoc, `tsc --checkJs`) and runs the tests. The tests drive the real lamp classes against a fake lamp on a real TCP socket and assert on what reaches the wire. The HAP side, including the Adaptive Lighting members HAP-NodeJS does not publish, runs against the real `@homebridge/hap-nodejs`, pinned to the version Homebridge ships, with a hub's captured Transition Control writes.

## Credits

This plugin grew out of the author's fork of [vieira/homebridge-yeelight-wifi](https://github.com/vieira/homebridge-yeelight-wifi), and was then written anew. MIT licensed.
