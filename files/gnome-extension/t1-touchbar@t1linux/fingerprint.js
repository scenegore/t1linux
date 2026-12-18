// Brings Touch ID back on the lock screen after sleep.
//
// When the lid opens, the lock screen starts a fingerprint check at once,
// often while the system is still resuming (or still cancelling a suspend
// the lid reopen interrupted). fprintd keeps the reader asleep until logind
// reports the wake, so that first check fails, GNOME drops fingerprint for
// the rest of the dialog, and only the password is left.
//
// After logind reports the wake (PrepareForSleep false), this restarts the
// unlock dialog's authentication a few times over ~20 s if fingerprint is
// not running, but only while the password field is empty and nothing is
// being verified, so it never discards typing or interrupts an attempt.
// It touches GNOME Shell internals, so metadata.json pins the Shell version.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as AuthPrompt from 'resource:///org/gnome/shell/gdm/authPrompt.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const FINGERPRINT_SERVICE = 'gdm-fingerprint';
// The Touch ID service needs the T1 back after a real resume: keep checking.
const RETRY_DELAYS_MS = [1500, 2500, 3000, 4000, 4000, 5000];

export class FingerprintRecovery {
    constructor() {
        this._subscription = 0;
        this._timer = 0;
    }

    start() {
        this._subscription = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1',
            'org.freedesktop.login1.Manager',
            'PrepareForSleep',
            '/org/freedesktop/login1',
            null,
            Gio.DBusSignalFlags.NONE,
            (_connection, _sender, _path, _iface, _signal, parameters) => {
                const [sleeping] = parameters.deep_unpack();
                this._cancel();
                if (!sleeping)
                    this._schedule(0);
            });
    }

    stop() {
        if (this._subscription)
            Gio.DBus.system.signal_unsubscribe(this._subscription);
        this._subscription = 0;
        this._cancel();
    }

    _cancel() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _schedule(step) {
        if (step >= RETRY_DELAYS_MS.length)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETRY_DELAYS_MS[step], () => {
            this._timer = 0;
            try {
                const prompt = this._idlePromptWithoutFingerprint();
                if (prompt)
                    prompt.reset();
            } catch (e) {
                logError(e, 't1-touchbar: fingerprint restart');
            }
            this._schedule(step + 1);
            return GLib.SOURCE_REMOVE;
        });
    }

    // The unlock dialog's prompt, when it waits for input, nothing is typed,
    // and fingerprint verification is not running.
    _idlePromptWithoutFingerprint() {
        if (!Main.screenShield?.locked)
            return null;
        const prompt = Main.screenShield._dialog?._authPrompt;
        const verifier = prompt?._userVerifier;
        if (!prompt || !verifier)
            return null;
        if (prompt.verificationStatus !== AuthPrompt.AuthPromptStatus.VERIFYING)
            return null;
        if (prompt._entry?.get_text())
            return null;
        // A Touch ID check is still in flight (often still loading the
        // keybag right after a wake): resetting now would cancel it.
        if (touchIdBusy())
            return null;
        // Unknown Shell internals: do nothing rather than reset blindly.
        const fingerprintActive = fingerprintRunning(verifier);
        if (fingerprintActive === null || fingerprintActive)
            return null;
        return prompt;
    }
}

// The Touch ID broker keeps this file while a check (or its result) is on
// the Touch Bar. Readable by members of the t1bridge group.
const TOUCH_ID_STATE = '/run/t1bridge/touch-id-state.json';

function touchIdBusy() {
    return GLib.file_test(TOUCH_ID_STATE, GLib.FileTest.EXISTS);
}

// true/false whether the fingerprint conversation runs, null if unknown.
// GNOME <= 48 keeps the active services on the verifier; GNOME 49+ keeps a
// set on each of the verifier's auth service objects.
function fingerprintRunning(verifier) {
    if (verifier._activeServices instanceof Set)
        return verifier._activeServices.has(FINGERPRINT_SERVICE);
    const services = verifier._authServices;
    if (!Array.isArray(services) || services.length === 0)
        return null;
    let known = false;
    for (const s of services) {
        if (!(s._activeServices instanceof Set))
            continue;
        known = true;
        if (s._activeServices.has(FINGERPRINT_SERVICE))
            return true;
    }
    return known ? false : null;
}
