// F1–F12 typed from the desktop scene (the "function keys" default mode),
// through a Clutter virtual keyboard: apps see ordinary key presses.

import Clutter from 'gi://Clutter';

const KEYVALS = [
    Clutter.KEY_F1, Clutter.KEY_F2, Clutter.KEY_F3, Clutter.KEY_F4,
    Clutter.KEY_F5, Clutter.KEY_F6, Clutter.KEY_F7, Clutter.KEY_F8,
    Clutter.KEY_F9, Clutter.KEY_F10, Clutter.KEY_F11, Clutter.KEY_F12,
];

export class FunctionKeys {
    constructor() {
        this._device = null;
    }

    // n = 1..12
    press(n) {
        const keyval = KEYVALS[n - 1];
        if (!keyval)
            return;
        if (!this._device) {
            const seat = Clutter.get_default_backend().get_default_seat();
            this._device = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        }
        const time = Clutter.get_current_event_time() * 1000;
        this._device.notify_keyval(time, keyval, Clutter.KeyState.PRESSED);
        this._device.notify_keyval(time, keyval, Clutter.KeyState.RELEASED);
    }

    destroy() {
        this._device?.run_dispose();
        this._device = null;
    }
}
