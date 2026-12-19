// Keep awake: stops the screen from blanking and the machine from suspending
// when idle, for a while, until switched off, or by rule (while charging,
// while an external display is connected). Uses GNOME's session inhibitor,
// the same as a video player does. Closing the lid still sleeps.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const INHIBIT_SUSPEND = 4;
const INHIBIT_IDLE = 8;
const DURATIONS = [[30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [0, 'Until switched off']];

const UPowerIface = `
<node><interface name="org.freedesktop.UPower">
  <property name="OnBattery" type="b" access="read"/>
</interface></node>`;
const UPowerProxy = Gio.DBusProxy.makeProxyWrapper(UPowerIface);

// A cup where the icon theme has one, else a sun / moon.
export function awakeIcon(on) {
    return Gio.ThemedIcon.new_from_names(on
        ? ['caffeine-cup-full-symbolic', 'display-brightness-symbolic']
        : ['caffeine-cup-empty-symbolic', 'weather-clear-night-symbolic']);
}

export class KeepAwake {
    constructor(menu, settings, onChange) {
        this._settings = settings;
        this._onChange = onChange;
        this._cookie = null;
        this._until = null;          // monotonic µs, 0 = indefinitely, null = off
        this._timerId = 0;

        this._sub = new PopupMenu.PopupSubMenuMenuItem('Keep awake', true);
        menu.addMenuItem(this._sub);
        this._offItem = this._sub.menu.addAction('Off', () => this._setManual(null));
        for (const [minutes, label] of DURATIONS)
            this._sub.menu.addAction(label, () => this._setManual(minutes));
        this._sub.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._ruleItems = [
            ['awake-while-charging', 'While charging'],
            ['awake-while-external-display', 'While an external display is connected'],
        ].map(([key, label]) => {
            const item = new PopupMenu.PopupSwitchMenuItem(label, settings.get_boolean(key));
            item.connect('toggled', (_i, state) => settings.set_boolean(key, state));
            this._sub.menu.addMenuItem(item);
            return [key, item];
        });

        settings.connectObject(
            'changed::awake-while-charging', () => this._evaluate(),
            'changed::awake-while-external-display', () => this._evaluate(),
            this);
        new UPowerProxy(Gio.DBus.system, 'org.freedesktop.UPower', '/org/freedesktop/UPower',
            (proxy, error) => {
                if (error)
                    return;
                this._upower = proxy;
                proxy.connectObject('g-properties-changed', () => this._evaluate(), this);
                this._evaluate();
            });
        Main.layoutManager.connectObject('monitors-changed', () => this._evaluate(), this);
        this._evaluate();
    }

    destroy() {
        this._settings.disconnectObject(this);
        this._upower?.disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;
        this._uninhibit();
        this._sub.destroy();
    }

    get active() {
        return this._cookie !== null || this._pending;
    }

    _setManual(minutes) {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (minutes === null) {
            this._until = null;
        } else if (minutes === 0) {
            this._until = 0;
        } else {
            this._until = GLib.get_monotonic_time() + minutes * 60e6;
            this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 30, () => {
                this._evaluate();
                return this._until ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
            });
        }
        this._evaluate();
    }

    _reason() {
        if (this._until === 0)
            return 'on';
        if (this._until) {
            const left = Math.ceil((this._until - GLib.get_monotonic_time()) / 60e6);
            if (left > 0)
                return `${left} min left`;
            this._until = null;
        }
        if (this._settings.get_boolean('awake-while-charging') && this._upower && !this._upower.OnBattery)
            return 'charging';
        if (this._settings.get_boolean('awake-while-external-display') &&
            Main.layoutManager.monitors.length > 1)
            return 'external display';
        return null;
    }

    _evaluate() {
        const reason = this._reason();
        this._sub.label.text = reason ? `Keep awake: ${reason}` : 'Keep awake: off';
        this._sub.icon.gicon = awakeIcon(!!reason);
        for (const [key, item] of this._ruleItems)
            item.setToggleState(this._settings.get_boolean(key));
        if (reason)
            this._inhibit(reason);
        else
            this._uninhibit();
        this._onChange();
    }

    _inhibit(reason) {
        if (this._cookie !== null || this._pending)
            return;
        this._pending = true;
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['mbp-status', 0, `Keep awake (${reason})`,
                INHIBIT_IDLE | INHIBIT_SUSPEND]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                this._pending = false;
                try {
                    [this._cookie] = conn.call_finish(res).deepUnpack();
                } catch (e) {
                    logError(e, 'mbp-status: keep awake');
                    return;
                }
                // Switched off while the call was running.
                if (!this._reason())
                    this._uninhibit();
                this._onChange();
            });
    }

    _uninhibit() {
        if (this._cookie === null)
            return;
        const cookie = this._cookie;
        this._cookie = null;
        Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager',
            'org.gnome.SessionManager', 'Uninhibit', new GLib.Variant('(u)', [cookie]),
            null, Gio.DBusCallFlags.NONE, -1, null, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    logError(e, 'mbp-status: keep awake off');
                }
            });
    }
}
