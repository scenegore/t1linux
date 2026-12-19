// External display brightness in Quick Settings, over DDC/CI (ddcutil).
//
// GNOME's own brightness slider only drives the built-in panel. This adds an
// "External displays" slider next to it: the slider sets every external
// monitor at once, its menu has one slider per monitor. Monitors are found
// with `ddcutil detect` only while an external monitor is connected (the scan
// opens every I2C bus, which would wake a sleeping dGPU), and values are
// re-read when Quick Settings opens, so the monitor's own buttons are seen.
// Each bus has at most one ddcutil running; a newer value waits for it.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {QuickSlider, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Slider} from 'resource:///org/gnome/shell/ui/slider.js';

const DDCUTIL = 'ddcutil';
const DETECT_DELAY_MS = 2000;

function run(argv) {
    return new Promise((resolve, reject) => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        } catch (e) {
            reject(e);
            return;
        }
        proc.communicate_utf8_async(null, null, (p, result) => {
            try {
                const [, stdout] = p.communicate_utf8_finish(result);
                if (p.get_successful())
                    resolve(stdout ?? '');
                else
                    reject(new Error(`${argv.join(' ')} failed`));
            } catch (e) {
                reject(e);
            }
        });
    });
}

// `ddcutil detect --brief`: blocks headed "Display N" (usable) or
// "Invalid display" (the built-in panel), each with an I2C bus and a
// "MFG:Model:Serial" monitor line.
function parseDetect(text) {
    const displays = [];
    let current = null;
    for (const line of text.split('\n')) {
        if (/^\S/.test(line)) {
            current = /^Display \d+/.test(line) ? {} : null;
            if (current)
                displays.push(current);
            continue;
        }
        if (!current)
            continue;
        const bus = line.match(/I2C bus:\s+\/dev\/i2c-(\d+)/);
        if (bus)
            current.bus = Number(bus[1]);
        const monitor = line.match(/Monitor:\s+([^:]*):([^:]*):/);
        if (monitor)
            current.name = monitor[2].trim() || (monitor[1].trim() ? `${monitor[1].trim()} display` : 'Display');
    }
    return displays.filter(d => Number.isInteger(d.bus));
}

class DdcDisplay {
    constructor({bus, name}, onChanged) {
        this.bus = bus;
        this.name = name ?? `Display ${bus}`;
        this.max = 100;
        this.value = null;
        this._onChanged = onChanged;
        this._busy = false;
        this._pending = null;
        this._destroyed = false;
    }

    get fraction() {
        return this.value === null ? 0 : this.value / this.max;
    }

    async read() {
        if (this._busy)
            return;
        this._busy = true;
        try {
            const out = await run([DDCUTIL, '--bus', `${this.bus}`, 'getvcp', '10', '--brief']);
            const m = out.match(/VCP 10 C (\d+) (\d+)/);
            if (m && !this._destroyed) {
                this.value = Number(m[1]);
                this.max = Number(m[2]) || 100;
                this._onChanged(this);
            }
        } catch (e) {
            // The monitor stopped answering (unplugged, asleep): keep the last value.
        } finally {
            this._busy = false;
            this._flush();
        }
    }

    set(fraction) {
        this._pending = Math.round(Math.max(0, Math.min(1, fraction)) * this.max);
        this.value = this._pending;
        this._flush();
    }

    async _flush() {
        if (this._busy || this._pending === null || this._destroyed)
            return;
        const value = this._pending;
        this._pending = null;
        this._busy = true;
        try {
            await run([DDCUTIL, '--bus', `${this.bus}`, 'setvcp', '10', `${value}`, '--noverify']);
        } catch (e) {
            log(`mbp-status: brightness ${this.name}: ${e.message}`);
        } finally {
            this._busy = false;
            this._flush();
        }
    }

    destroy() {
        this._destroyed = true;
        this._pending = null;
    }
}

const ExternalBrightnessItem = GObject.registerClass(
class ExternalBrightnessItem extends QuickSlider {
    _init() {
        super._init({
            iconName: 'video-display-symbolic',
            menuButtonAccessibleName: 'Open external display brightness menu',
        });
        this.slider.accessible_name = 'External display brightness';
        this.menu.setHeader('video-display-symbolic', 'External displays');
        this._section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._section);
        this._displays = [];
        this._sliders = new Map();
        this.visible = false;

        this.slider.connect('notify::value', () => {
            if (this._syncing)
                return;
            for (const display of this._displays) {
                display.set(this.slider.value);
                this._setSlider(this._sliders.get(display), display.fraction);
            }
        });
    }

    setDisplays(displays) {
        this._displays = displays;
        this._sliders.clear();
        this._section.removeAll();
        for (const display of displays) {
            this._section.addMenuItem(new PopupMenu.PopupMenuItem(display.name, {reactive: false}));
            const slider = new Slider(display.fraction);
            slider.accessible_name = `${display.name} brightness`;
            slider.connect('notify::value', () => {
                if (this._syncing)
                    return;
                display.set(slider.value);
                this._syncMain();
            });
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false});
            item.add_child(new St.Bin({
                style_class: 'slider-bin', child: slider, reactive: true, can_focus: true,
                x_expand: true, y_align: Clutter.ActorAlign.CENTER,
            }));
            this._section.addMenuItem(item);
            this._sliders.set(display, slider);
        }
        this.visible = displays.length > 0;
        this.menuEnabled = displays.length > 1;
        this._syncMain();
    }

    displayChanged(display) {
        const slider = this._sliders.get(display);
        if (slider)
            this._setSlider(slider, display.fraction);
        this._syncMain();
    }

    _syncMain() {
        const known = this._displays.filter(d => d.value !== null);
        if (known.length)
            this._setSlider(this.slider, Math.max(...known.map(d => d.fraction)));
    }

    _setSlider(slider, value) {
        if (!slider || slider.dragging)
            return;
        this._syncing = true;
        slider.value = value;
        this._syncing = false;
    }
});

export const ExternalBrightness = GObject.registerClass(
class ExternalBrightness extends SystemIndicator {
    _init() {
        super._init();
        this._item = new ExternalBrightnessItem();
        this._displays = [];
        this._detectId = 0;
        this._generation = 0;
        this._available = GLib.find_program_in_path(DDCUTIL) !== null;

        // Full width, right below GNOME's own brightness slider (the grid
        // lays children out in order); at the end if that is not found.
        const quickSettings = Main.panel.statusArea.quickSettings;
        quickSettings.addExternalIndicator(this, 2);
        const brightness = quickSettings._brightness?.quickSettingsItems?.at(-1);
        const after = brightness?.get_parent() ? brightness.get_next_sibling() : null;
        if (after)
            quickSettings.menu.insertItemBefore(this._item, after, 2);
        else
            quickSettings.menu.addItem(this._item, 2);
        this.quickSettingsItems.push(this._item);

        Main.layoutManager.connectObject('monitors-changed', () => this._queueDetect(), this);
        quickSettings.menu.connectObject('open-state-changed', (_menu, open) => {
            if (open)
                this._displays.forEach(d => d.read());
        }, this);
        this._queueDetect(0);
    }

    _queueDetect(delay = DETECT_DELAY_MS) {
        if (this._detectId)
            GLib.source_remove(this._detectId);
        this._detectId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
            this._detectId = 0;
            this._detect().catch(e => logError(e, 'mbp-status: ddc detect'));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _detect() {
        const generation = ++this._generation;
        // An external monitor is on when there is more than one monitor, or
        // one with the built-in panel off (lid closed).
        const count = Main.layoutManager.monitors.length;
        const builtinOn = global.backend.get_monitor_manager?.()?.get_is_builtin_display_on?.() ?? true;
        let found = [];
        if (this._available && (count > 1 || (count === 1 && !builtinOn))) {
            try {
                found = parseDetect(await run([DDCUTIL, 'detect', '--brief']));
            } catch (e) {
                found = [];
            }
        }
        if (generation !== this._generation)
            return;
        this._displays.forEach(d => d.destroy());
        this._displays = found.map(info => new DdcDisplay(info, d => this._item.displayChanged(d)));
        this._item.setDisplays(this._displays);
        this._displays.forEach(d => d.read());
    }

    destroy() {
        if (this._detectId)
            GLib.source_remove(this._detectId);
        this._generation++;
        this._displays.forEach(d => d.destroy());
        Main.layoutManager.disconnectObject(this);
        Main.panel.statusArea.quickSettings.menu.disconnectObject(this);
        this.quickSettingsItems.forEach(item => item.destroy());
        super.destroy();
    }
});
