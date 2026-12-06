# Battery life: measurements and expectations

Measured on 2026-12-06 on the reference MacBookPro13,3 (Fedora 44, kernel 6.19.10, GNOME Wayland)
with everything in this repo installed, including `mbp-tbauto` (Thunderbolt chips off on battery
when nothing is plugged in).

These are short measurements on one machine with one used battery. Treat them as a realistic
ballpark, not a benchmark. Your battery health, brightness, browser and workload will move them.

## The machine

| | |
|---|---|
| Battery | 76 Wh design, **~61 Wh full charge** at 80 % health / 193 cycles (`charge_full` 5189 mAh vs `charge_full_design` 6669 mAh) |
| Screen brightness | 193 / 1023 (`gmux_backlight`, about 19 %) unless noted |
| Plugged in | nothing (charger, hubs, displays all unplugged) |
| Radeon | runtime-suspended (BACO) the whole time unless noted |

Runtime figures below are for a full ~61 Wh battery. Scale them by your own `charge_full`.

## Awake

| Workload | Average draw | Runtime from full | Notes |
|---|---|---|---|
| Idle, screen on | **8.97 W** | **~6.8 h** | 3 min average, Thunderbolt auto-off active |
| Idle, screen on, Thunderbolt chips kept on | 10.38 W | ~5.9 h | same conditions, `mbp-tbauto` stopped: **auto-off saves ~1.4 W** |
| Light use (terminal, light browsing), brightness 84 | 9.2 W | ~6.6 h | 10 min, before `mbp-tbauto` existed; with it, expect ~1.4 W less |
| YouTube in a Firefox-based browser (Flatpak), default codecs | **16.7 W** | **~3.6 h** | 10 min. YouTube serves VP9/AV1, which the Skylake HD 530 **cannot decode in hardware**: the decoder process used ~85 % of a core |
| YouTube with [enhanced-h264ify](https://github.com/alextrv/enhanced-h264ify) | **14.1 W** | **~4.3 h** | 5 min. H.264 is decoded on the Intel GPU via VA-API (`iHD`); decoder CPU ~5 %. The rest is the YouTube page itself (~75 % of a core) and the compositor |

Rough expectations from full, at low-to-mid brightness:

- notes, documents, light browsing: **~6–7 h**
- video in the browser (with H.264 forced): **~4–4.5 h**
- a mixed day: **~4.5–5.5 h** of screen-on time
- heavy use (Radeon, compiling, games): a few hours (not measured)

### Video tips

- **Force H.264 for YouTube** (enhanced-h264ify or similar). Skylake decodes H.264 and HEVC in
  hardware, not VP9 or AV1. It costs nothing visible on a laptop screen (H.264 tops out at 1080p)
  and saved ~2.6 W here.
- Flatpak Firefox/Zen/LibreWolf need `org.freedesktop.Platform.VAAPI.Intel` and
  `org.freedesktop.Platform.codecs-extra` for the runtime they use. Check that hardware decoding
  is active: the "RDD Process" should sit at a few percent CPU while a video plays, not 50–100 %.
- Lighter players (mpv + yt-dlp, FreeTube) probably do better than YouTube in a browser tab;
  not measured.

## Asleep (S3, lid closed)

| | |
|---|---|
| Test | one uninterrupted S3 of 95 min, lid closed, on battery, no wake-ups |
| Charge lost | 89–126 mAh (range = settled before/after averages vs. raw readings at suspend/resume) |
| Average draw asleep | **~0.65–0.9 W** |
| Per hour | **~1–1.5 % of a full charge** |
| Overnight (8 h) | ~9–12 % |
| Full battery lasts asleep | **~3–4 days** |

Usable for day-to-day use (close the lid between uses). It is somewhat higher than a well-tuned
laptop in S3 (~0.3–0.5 W), so there is probably something left to trim. There is no hibernate or
"standby" fallback (see STATUS.md), so a laptop left asleep for 4+ days will run flat.

## How it was measured (and pitfalls)

- **Awake:** `current_now × voltage_now` from `/sys/class/power_supply/BAT0`, sampled every 2–5 s,
  after a settle period. This instantaneous reading is steady and trustworthy.
- **Asleep:** compare `charge_now` before and after a long sleep. A systemd-sleep hook that logs
  `charge_now` at `pre` and `post` makes this easy.
- **`charge_now` is noisy on this battery.** Apple's gauge re-estimates its charge constantly; for a
  few minutes after a wake it can even *rise* while discharging. Swings of ±30 mAh are normal,
  so a short (10–30 min) sleep test cannot measure sleep drain. Sleep for 90 min or more, and
  average a few minutes of readings before and after.
- `BAT0/capacity` is relative to the **design** capacity on this firmware, not to the current full
  charge: it can show 78 % when the battery is actually 96 % charged. Use
  `charge_now / charge_full` (or `upower -d`).
