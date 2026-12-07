// Notifications for the Touch Bar. Follows GNOME's own banner rules
// (messageTray.js _onNotificationRequestBanner): a notification shows only
// when GNOME would show a banner for it, so Do Not Disturb, per-app banner
// settings and low-urgency notifications are respected. Nothing shows while
// the screen is locked.
//
// What the Touch Bar shows, GNOME does not also pop up on screen: the
// MessageTray's _updateState (the only place a queued banner is shown) is
// wrapped to drop notifications `claim` takes. They stay unread in GNOME's
// notification list. GNOME still pops up critical notifications, and
// everything while the Touch Bar is disconnected or the lid is closed.
//
// Two views of the same stream:
//   current  the newest notification, until its timeout (banner/fullwidth)
//   badges   per app: icon + unread count, until tapped or dismissed

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

const MAX_BADGES = 6;

// The app a source belongs to, looked up when the notification arrives
// (the source may be gone by the time it is tapped).
function appFor(source) {
    const app = source?.app ?? source?._app ?? null;
    if (app)
        return app;
    const name = source?.title;
    if (!name)
        return null;
    const lower = name.toLowerCase();
    return Shell.AppSystem.get_default().get_installed()
        .map(info => Shell.AppSystem.get_default().lookup_app(info.get_id()))
        .find(a => a && a.get_name().toLowerCase() === lower) ?? null;
}

// Tap: let the app handle the notification (opens the chat, mail, ...) if it
// still exists, then bring the app to the front either way.
function openFrom(notification, app) {
    try {
        if (notification && !notification._destroyed)
            notification.activate();
    } catch (e) {
        logError(e, 't1-touchbar: notification activate failed');
    }
    try {
        if (app) {
            app.activate();
            Main.overview.hide();
        }
    } catch (e) {
        logError(e, 't1-touchbar: opening the app failed');
    }
}

export class NotificationWatcher {
    constructor(onChange) {
        this._onChange = onChange;
        this._timeoutMs = 11000;
        this.current = null;
        this._badges = new Map();   // source -> {source, notifications: Set}
        this._timeoutId = 0;
        this._sources = new Set();
        this._originalUpdateState = null;
        this._lid = null;
        // Set by the controller: true while the Touch Bar can show notifications.
        this.available = () => false;
    }

    // Would the Touch Bar show this one (so GNOME should not pop it up)?
    _claims(notification) {
        const source = notification.source;
        return !!source && this.available() && !this.lidClosed &&
            notification.urgency !== MessageTray.Urgency.CRITICAL &&
            this._shouldShow(source, notification);
    }

    get lidClosed() {
        return this._lid?.get_cached_property('LidClosed')?.unpack() ?? false;
    }

    set timeoutMs(value) {
        this._timeoutMs = value;
    }

    start() {
        const watcher = this;
        const proto = MessageTray.MessageTray.prototype;
        this._originalUpdateState = proto._updateState;
        const original = this._originalUpdateState;
        proto._updateState = function (...args) {
            if (this._notificationQueue?.length) {
                this._notificationQueue = this._notificationQueue.filter(
                    n => n === this._notification || !watcher._claims(n));
            }
            return original.apply(this, args);
        };
        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, 'org.freedesktop.login1', '/org/freedesktop/login1',
            'org.freedesktop.login1.Manager', null, (_o, result) => {
                try {
                    this._lid = Gio.DBusProxy.new_for_bus_finish(result);
                } catch (e) {
                    this._lid = null;
                }
            });
        const tray = Main.messageTray;
        tray.connectObject('source-added', (_tray, source) => this._watchSource(source), this);
        for (const source of tray.getSources())
            this._watchSource(source);
    }

    stop() {
        if (this._originalUpdateState) {
            MessageTray.MessageTray.prototype._updateState = this._originalUpdateState;
            this._originalUpdateState = null;
        }
        this._lid = null;
        Main.messageTray.disconnectObject(this);
        for (const source of this._sources)
            source.disconnectObject(this);
        this._sources.clear();
        this._badges.clear();
        this._clearTimeout();
        this.current = null;
    }

    get badges() {
        return [...this._badges.values()].slice(-MAX_BADGES);
    }

    _watchSource(source) {
        if (this._sources.has(source))
            return;
        this._sources.add(source);
        source.connectObject(
            'notification-request-banner', (_s, notification) => this._onBanner(source, notification),
            'notification-removed', (_s, notification) => this._forget(source, notification),
            'destroy', () => {
                this._sources.delete(source);
                source.disconnectObject(this);
                this._badges.delete(source);
                this._onChange();
            },
            this);
    }

    _shouldShow(source, notification) {
        // No `acknowledged` check: GNOME acknowledges a notification as soon as
        // it pops it up, which happens before this handler runs.
        if (Main.sessionMode.isLocked)
            return false;
        if (notification.urgency === MessageTray.Urgency.LOW)
            return false;
        return source.policy.showBanners || notification.urgency === MessageTray.Urgency.CRITICAL;
    }

    _onBanner(source, notification) {
        if (!this._shouldShow(source, notification))
            return;
        let badge = this._badges.get(source);
        if (!badge) {
            badge = {source, notifications: new Set(), app: appFor(source)};
            this._badges.set(source, badge);
        }
        badge.notifications.add(notification);
        // newest app last
        this._badges.delete(source);
        this._badges.set(source, badge);
        this.current = {source, notification, app: appFor(source)};
        // The next scene lights the Touch Bar if it dimmed or went dark idle.
        this.wakePending = true;
        this._clearTimeout();
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, this._timeoutMs, () => {
            this._timeoutId = 0;
            this.current = null;
            this._onChange();
            return GLib.SOURCE_REMOVE;
        });
        this._onChange();
    }

    _forget(source, notification) {
        const badge = this._badges.get(source);
        if (badge) {
            badge.notifications.delete(notification);
            if (!badge.notifications.size)
                this._badges.delete(source);
        }
        // The banner stays for its full time even when the app withdraws the
        // notification (Discord replaces and closes its own quickly).
        this._onChange();
    }

    _clearTimeout() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
    }

    _dismissCurrent(notify = true) {
        this._clearTimeout();
        this.current = null;
        if (notify)
            this._onChange();
    }

    // Banner/full-width: tap opens it (as clicking the GNOME banner would).
    activateCurrent() {
        const current = this.current;
        this._dismissCurrent();
        if (!current)
            return;
        this._badges.get(current.source)?.notifications.delete(current.notification);
        this._pruneBadge(current.source);
        openFrom(current.notification, current.app);
    }

    // × on the Touch Bar only hides it here; it stays in GNOME's list.
    hideCurrent() {
        this._dismissCurrent();
    }

    // Badge tap: open the app's newest notification and clear the badge.
    activateBadge(index) {
        const badge = this.badges[index];
        if (!badge)
            return;
        const newest = [...badge.notifications].pop();
        this._badges.delete(badge.source);
        if (this.current?.source === badge.source)
            this._dismissCurrent(false);
        this._onChange();
        openFrom(newest, badge.app);
    }

    _pruneBadge(source) {
        const badge = this._badges.get(source);
        if (badge && !badge.notifications.size)
            this._badges.delete(source);
        this._onChange();
    }
}
