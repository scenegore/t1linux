// Desktop presence for the renderer: input idle and display power, as events.
//
// The renderer dims the Touch Bar after a minute without input and blanks it
// with the screen. Without this it learns both by running the desktop
// provider every second; with it, it hears about each change as it happens
// (and wakes the bar instantly) and polls the provider only every 10 s.
//
// Idle: Mutter's core idle monitor. A persistent idle watch fires when input
// has stopped for IDLE_AFTER_MS; a one-shot user-active watch then fires on
// the next input. Display power: the PowerSaveMode property of Mutter's
// DisplayConfig D-Bus service (0 on, 1-3 standby/suspend/off, -1 unknown,
// treated as on), watched through an async proxy.

import Gio from 'gi://Gio';

const IDLE_AFTER_MS = 1000;

export class Presence {
    constructor(onChange) {
        this._onChange = onChange;
        this._idle = false;
        this._displayOff = false;
        this._monitor = null;
        this._idleWatch = 0;
        this._activeWatch = 0;
        this._proxy = null;
        this._proxySignal = 0;
        this._cancellable = null;
    }

    start() {
        this._monitor = global.backend.get_core_idle_monitor();
        this._idle = this._monitor.get_idletime() >= IDLE_AFTER_MS;
        this._idleWatch = this._monitor.add_idle_watch(IDLE_AFTER_MS, () => {
            this._idle = true;
            this._watchActive();
            this._onChange();
        });
        if (this._idle)
            this._watchActive();

        this._cancellable = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SESSION,
            Gio.DBusProxyFlags.GET_INVALIDATED_PROPERTIES,
            null,
            'org.gnome.Mutter.DisplayConfig',
            '/org/gnome/Mutter/DisplayConfig',
            'org.gnome.Mutter.DisplayConfig',
            this._cancellable,
            (_source, result) => {
                try {
                    this._proxy = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    return;
                }
                this._proxySignal = this._proxy.connect('g-properties-changed',
                    () => this._readPower());
                this._readPower();
            });
    }

    stop() {
        this._cancellable?.cancel();
        this._cancellable = null;
        if (this._proxySignal)
            this._proxy.disconnect(this._proxySignal);
        this._proxySignal = 0;
        this._proxy = null;
        for (const id of [this._idleWatch, this._activeWatch]) {
            if (id)
                this._monitor.remove_watch(id);
        }
        this._idleWatch = 0;
        this._activeWatch = 0;
        this._monitor = null;
    }

    // The renderer's `presence` message: idle_ms 0 means input is happening
    // now and continues until the next message.
    message() {
        return {
            type: 'presence',
            idle_ms: this._idle && this._monitor ? this._monitor.get_idletime() : 0,
            display_off: this._displayOff,
        };
    }

    _watchActive() {
        if (this._activeWatch)
            return;
        this._activeWatch = this._monitor.add_user_active_watch(() => {
            this._activeWatch = 0;
            this._idle = false;
            this._onChange();
        });
    }

    _readPower() {
        const value = this._proxy?.get_cached_property('PowerSaveMode');
        const off = value ? value.unpack() > 0 : false;
        if (off === this._displayOff)
            return;
        this._displayOff = off;
        this._onChange();
    }
}
