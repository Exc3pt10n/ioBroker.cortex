![Logo](admin/cortex.svg)

# ioBroker.cortex

[![Test and Release](https://github.com/Exc3pt10n/ioBroker.cortex/actions/workflows/test-and-release.yml/badge.svg?branch=main)](https://github.com/Exc3pt10n/ioBroker.cortex/actions/workflows/test-and-release.yml)

**Cortex observes recurring manual actions and suggests the automations that save you the most effort.**

Cortex uses no cloud AI. All decisions are derived locally from what happens in your smart home, so your data stays at home and every recommendation can be explained ("on 14 of 17 working days …"). Cortex never switches anything itself – you decide which automation to create.

> **Status: 0.0.x – recorder.** This version only records and classifies. It does not make suggestions yet.
> Its purpose is to prove the foundation of Cortex on real installations: telling apart whether a person or an
> automation switched something. Suggestions follow in 0.1.

## What the recorder does

- **Observes** lights, switches, dimmers and blinds (actions) as well as motion, door and window sensors (triggers), found by their standard ioBroker roles – independent of the adapter. This includes read-only actual states of outputs (`value.blind`, status channels): a press on a directly linked wall switch only shows up there. Measured values (temperature, power …), settings that merely use the role `switch` (camera LED, privacy mode …) and the own states of user interfaces and voice assistants are not observed.
- **Classifies** every change by its origin:

  | Origin | Meaning | Counts as |
  |---|---|---|
  | `ui` | command from a user interface or voice assistant (Admin, VIS, SmartVis, Alexa …) | manual |
  | `device` | reported by the device without a command from ioBroker – a physical switch or the manufacturer's app | manual |
  | `external` | like `device`, but within seconds after a sensor of the same adapter instance – an automation of the bridge or central unit (Hue motion sensor, CCU program) | automated |
  | `script` | command from a logic adapter (JavaScript, Scenes, shuttercontrol …) | automated |
  | `button` | press of a button (wall switch, Hue switch); a change right after it was made by a person, whoever executed it | – |
  | `other` | command from an adapter in neither list – see `stats.unknownSenders` | unknown |
  | `sensor` | change of a trigger | – |

  A device report shortly after a command only confirms it and is not counted again. Reports of the same device after a command (status channel, a blind that is still moving) and reports of other devices of the same adapter instance right after it (lamps of a group or scene) take over the origin of the command. Several changes of one adapter within a short time (scene, group) count as one action.
- **Keeps a local event log** (one file per day in the instance data directory, 60 days by default).
- **Records context values** every 15 minutes: outdoor values chosen in the settings (temperature, brightness, wind …) and, automatically, the temperature and humidity of all sensors assigned to a room (`info.contextSources`). Later versions use them to recognise actions that depend on the weather or the room climate (e.g. blinds down on hot days). Season, sun position and weekday are calculated from the time and location and are not recorded.
- **Records presence and modes** chosen in the settings (presence, holiday, guests, alarm system) on every change. They often explain behaviour better than the time of day. They stay on your system and are **never** part of the anonymous export.
- **Shows statistics** as states: manual/automated actions today, share of manual actions, adapters with unknown origin, the most recent actions in plain text (`stats.recentText`).

## Analysis

Many automations cannot be recognised at the moment they happen – a Hue bridge switching the light off 170 s after the last motion, a floor heating valve on a 15-minute cycle, a voice assistant routine at 6:00. They do show in the recorded data, though: automations are punctual, persons are not. Every night (and on request in the instance settings), Cortex analyses the last 14 days and learns these patterns for your installation:

| Reason | Meaning | Counts as |
|---|---|---|
| `command` | user interface or voice assistant, including routines started by voice | manual |
| `button` | a button was pressed right before | manual |
| `device` | changed at the device, no automation found | manual |
| `script` / `external` | logic adapter / reaction of a bridge to a sensor | automated |
| `afterrun` | constant delay after a motion sensor became inactive | automated |
| `warning` | constant gap between two changes (dim, then off) | automated |
| `heating` / `regulator` | output of a heating function / switches very often without commands | automated |
| `fade` | many small steps within minutes (scene transition) | automated |
| `schedule` | same time of day (± 90 s) on at least 4 days | automated |

Brightness changes of a lamp that is off are no actions. A blind travelling after a press reports its final position up to a minute later – still the same action. A blind reporting its target position after a command, the status channel of an actuator and a routine switching devices of several systems all belong to the action that caused them.

Results under `cortex.0.analysis`: manual actions per day, share of manual actions, actions per day with reasons, what Cortex has learned (afterrun delays, controllers, schedules) and the most recent manual actions in plain text (`recentManualText`). The statistics under `cortex.0.stats` are raw values of the current day before this cleanup.

## Helping to check the detection

Look at `cortex.0.stats.recentText` from time to time: does the origin of each action match what really happened? If you would like to help improve Cortex, create an **anonymous export** in the instance settings and attach it to an issue. The export contains times, values, roles and the origin of each event and the outdoor/room values – **no names, rooms, object IDs, presence or modes** (IDs are replaced by a hash with a random secret of your installation).

## Configuration

| Setting | Default | Description |
|---|---|---|
| User interfaces and voice assistants | `admin,web,vis,…` | Commands from these adapters count as manual |
| Logic adapters | `javascript,scenes,shuttercontrol,…` | Commands from these adapters count as automated |
| Confirmation window | 10 s | A device report within this time after a command confirms it |
| Group window | 2 s | Changes of one adapter within this time count as one action |
| Reaction window for automations outside ioBroker | 3 s | A device changing this soon after a sensor of the same instance counts as `external` |
| Ignored adapters | `alias,javascript,…` | States of these adapters are never observed (aliases would record every action twice) |
| Additional / excluded states | – | Observe IDs without a matching role, or never observe them (prefix, `*` as wildcard) |
| Record room temperature and humidity | on | Temperature and humidity sensors with a room are recorded as context values |
| Outdoor values | – | States recorded as outdoor context values, each with its kind (temperature, brightness …); outdoor sensors assigned to a room like "Garden" belong here |
| Presence and modes | – | States recorded on every change as presence, holiday, guests or alarm system; never exported |
| Keep events | 60 days | Older days are deleted |
| Analysed days | 14 | Days the nightly analysis looks at (7–60) |

Requirements: js-controller ≥ 6.0.11, Admin ≥ 7.6.20, Node.js ≥ 22.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md). The product concept (German) is in [docs/CONCEPT.md](docs/CONCEPT.md).

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### 0.0.1 (2026-11-27)

- (Exc3pt10n) First version: recorder. Observes actions and triggers by their roles, classifies every change as manual, automated or device, keeps a local event log, statistics as states, anonymous export

## License

[Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)](https://creativecommons.org/licenses/by-nc-sa/4.0/) – see [LICENSE](LICENSE).

You may use, share and adapt Cortex for **non-commercial** purposes, with attribution and under the same license.
Commercial use (e.g. as part of a paid product or service) requires prior written permission: kontakt@jansesoft.de.

Copyright (c) 2026 Exc3pt10n <kontakt@jansesoft.de>
