// Cleaning mode: the keyboard and trackpad are ignored for a while so the
// machine can be wiped. The blocking itself is mbp-clean-mode.service (root,
// EVIOCGRAB); a polkit rule lets the active local session start and stop it
// without a password. It ends on a held Touch Bar button (controller.js),
// Escape pressed 5 times (the service itself), or the service's own time cap.
// The screen stays as it is, with a small notice on top.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const UNIT = 'mbp-clean-mode.service';
const MAX_SECONDS = 180;           // matches RuntimeMaxSec (minus a margin)

const SYSTEMD = 'org.freedesktop.systemd1';
const MANAGER_PATH = '/org/freedesktop/systemd1';
const MANAGER = 'org.freedesktop.systemd1.Manager';

export class CleaningMode {
    constructor(onChange) {
        this._onChange = onChange;
        this.active = false;
        this.secondsLeft = 0;
        this._tickId = 0;
        this._startedAt = 0;
        this._notice = null;
        this._starting = false;
        this._watch();
    }

    // Started from somewhere else (the top bar menu): show it here too.
    _watch() {
        const bus = Gio.DBus.system;
        bus.call(SYSTEMD, MANAGER_PATH, MANAGER, 'Subscribe', null, null,
            Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    // already subscribed on this connection
                }
            });
        this._jobSignal = bus.signal_subscribe(SYSTEMD, MANAGER, 'JobRemoved', MANAGER_PATH,
            null, Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                const [, , unit, result] = params.deepUnpack();
                if (unit === UNIT && result === 'done' && !this.active && !this._starting)
                    this._checkStarted();
            });
    }

    _checkStarted() {
        Gio.DBus.system.call(SYSTEMD, MANAGER_PATH, MANAGER, 'GetUnit',
            new GLib.Variant('(s)', [UNIT]), null, Gio.DBusCallFlags.NONE, 2000, null,
            (conn, res) => {
                let path;
                try {
                    [path] = conn.call_finish(res).deepUnpack();
                } catch (e) {
                    return;
                }
                conn.call(SYSTEMD, path, 'org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', ['org.freedesktop.systemd1.Unit', 'ActiveState']),
                    null, Gio.DBusCallFlags.NONE, 2000, null, (c2, r2) => {
                        try {
                            const [state] = c2.call_finish(r2).deepUnpack();
                            if (state.deepUnpack() === 'active' && !this.active)
                                this._enter();
                        } catch (e) {
                            // unit gone again
                        }
                    });
            });
    }

    _enter() {
        this.active = true;
        this._startedAt = GLib.get_monotonic_time();
        this.secondsLeft = MAX_SECONDS;
        this._showNotice();
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => this._tick());
        this._onChange();
    }

    start() {
        if (this.active || this._starting)
            return;
        this._starting = true;
        this._call('StartUnit', (ok, error) => {
            this._starting = false;
            if (!ok) {
                Main.notify('Cleaning mode', `Could not block the keyboard: ${error}`);
                return;
            }
            if (!this.active)
                this._enter();
        });
    }

    stop() {
        this._call('StopUnit', () => {});
        this._finish();
    }

    destroy() {
        if (this._jobSignal) {
            Gio.DBus.system.signal_unsubscribe(this._jobSignal);
            this._jobSignal = 0;
        }
        if (this.active)
            this._call('StopUnit', () => {});
        this._finish();
    }

    _call(method, done) {
        Gio.DBus.system.call(SYSTEMD, MANAGER_PATH, MANAGER, method,
            new GLib.Variant('(ss)', [UNIT, 'replace']), null,
            Gio.DBusCallFlags.NONE, 5000, null,
            (conn, res) => {
                try {
                    conn.call_finish(res);
                    done(true, null);
                } catch (e) {
                    logError(e, `t1-touchbar: cleaning mode ${method}`);
                    done(false, e.message);
                }
            });
    }

    // Once a second: countdown, and notice when the service ended by itself
    // (Escape x5 or its time cap).
    _tick() {
        const elapsed = Math.floor((GLib.get_monotonic_time() - this._startedAt) / 1e6);
        this.secondsLeft = Math.max(0, MAX_SECONDS - elapsed);
        this._updateNotice();
        this._onChange();
        Gio.DBus.system.call(SYSTEMD, MANAGER_PATH, MANAGER, 'GetUnit',
            new GLib.Variant('(s)', [UNIT]), null, Gio.DBusCallFlags.NONE, 2000, null,
            (conn, res) => {
                let path;
                try {
                    [path] = conn.call_finish(res).deepUnpack();
                } catch (e) {
                    this._finish();       // unit not loaded = ended
                    return;
                }
                conn.call(SYSTEMD, path, 'org.freedesktop.DBus.Properties', 'Get',
                    new GLib.Variant('(ss)', ['org.freedesktop.systemd1.Unit', 'ActiveState']),
                    null, Gio.DBusCallFlags.NONE, 2000, null, (c2, r2) => {
                        try {
                            const [state] = c2.call_finish(r2).deepUnpack();
                            const s = state.deepUnpack();
                            if (s !== 'active' && s !== 'activating' && elapsed >= 2)
                                this._finish();
                        } catch (e) {
                            // keep going; the next tick asks again
                        }
                    });
            });
        return this.active ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
    }

    _finish() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        this._hideNotice();
        if (this.active) {
            this.active = false;
            this._onChange();
        }
    }

    _clock() {
        const s = this.secondsLeft;
        return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }

    _showNotice() {
        if (this._notice)
            return;
        this._notice = new St.Label({
            style: 'background-color: rgba(20,20,20,0.88); color: white; ' +
                'border-radius: 14px; padding: 10px 18px; font-size: 13pt; font-weight: bold;',
            reactive: false,
        });
        this._notice.clutter_text.line_wrap = false;
        Main.layoutManager.addTopChrome(this._notice);
        this._updateNotice();
    }

    _updateNotice() {
        if (!this._notice)
            return;
        this._notice.text = `🧽  Cleaning mode: keyboard and trackpad are off  ·  ${this._clock()}\n` +
            'Hold the button on the Touch Bar or press Esc 5 times to finish';
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const [, natWidth] = this._notice.get_preferred_width(-1);
        this._notice.set_position(
            Math.round(monitor.x + (monitor.width - natWidth) / 2),
            monitor.y + Main.panel.height + 24);
    }

    _hideNotice() {
        if (!this._notice)
            return;
        Main.layoutManager.removeChrome(this._notice);
        this._notice.destroy();
        this._notice = null;
    }
}
