// Now playing: the active MPRIS player's title, artist and state, kept up
// to date from D-Bus signals (no polling). A playing player wins; else the
// one that changed last.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const PREFIX = 'org.mpris.MediaPlayer2.';
const PATH = '/org/mpris/MediaPlayer2';
const PLAYER = 'org.mpris.MediaPlayer2.Player';

const SKIP_SECONDS = 10;

export class NowPlaying {
    constructor(onChange) {
        this._onChange = onChange;
        this._players = new Map(); // bus name -> {status, title, artist, desktop, stamp}
        this._owners = new Map();  // unique name -> bus name
        this._subs = [];
        this._cancellable = null;
        this._stamp = 0;
    }

    start() {
        this._cancellable = new Gio.Cancellable();
        const bus = Gio.DBus.session;
        this._subs.push(bus.signal_subscribe('org.freedesktop.DBus', 'org.freedesktop.DBus',
            'NameOwnerChanged', '/org/freedesktop/DBus', null, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [name, , owner] = params.deepUnpack();
                if (!name.startsWith(PREFIX))
                    return;
                if (owner)
                    this._refresh(name);
                else
                    this._remove(name);
            }));
        this._subs.push(bus.signal_subscribe(null, 'org.freedesktop.DBus.Properties',
            'PropertiesChanged', PATH, PLAYER, Gio.DBusSignalFlags.NONE,
            (_c, sender) => {
                const name = this._owners.get(sender);
                if (name)
                    this._refresh(name);
            }));
        bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'ListNames', null, null, Gio.DBusCallFlags.NONE, 1000, this._cancellable,
            (conn, result) => {
                try {
                    const [names] = conn.call_finish(result).deepUnpack();
                    names.filter(n => n.startsWith(PREFIX)).forEach(n => this._refresh(n));
                } catch (e) {
                    // Cancelled or no bus.
                }
            });
    }

    stop() {
        this._cancellable?.cancel();
        this._cancellable = null;
        for (const id of this._subs)
            Gio.DBus.session.signal_unsubscribe(id);
        this._subs = [];
        this._players.clear();
        this._owners.clear();
    }

    // {name, status, title, artist} of the player to show, or null.
    get active() {
        let best = null;
        for (const [name, p] of this._players) {
            if (!p.title || p.status === 'Stopped')
                continue;
            const score = (p.status === 'Playing' ? 1e12 : 0) + p.stamp;
            if (!best || score > best.score)
                best = {score, name, ...p};
        }
        return best;
    }

    call(method, name = this.active?.name) {
        if (!name)
            return;
        if (method === 'Next' || method === 'Previous') {
            this._skip(method, name);
            return;
        }
        Gio.DBus.session.call(name, PATH, PLAYER, method, null, null,
            Gio.DBusCallFlags.NONE, 1000, null, null);
    }

    // Next/Previous change track when the player can (music, playlists);
    // otherwise, as macOS does for a single video, they skip 10 s forward or
    // back. Browsers report a lone video as CanGoNext false, CanSeek true.
    _skip(method, name) {
        const bus = Gio.DBus.session;
        bus.call(name, PATH, 'org.freedesktop.DBus.Properties', 'GetAll',
            new GLib.Variant('(s)', [PLAYER]), null, Gio.DBusCallFlags.NONE, 1000, null,
            (conn, result) => {
                let props = {};
                try {
                    [props] = conn.call_finish(result).recursiveUnpack();
                } catch (e) {
                    // Unknown: just send the command.
                }
                const canTrack = props[method === 'Next' ? 'CanGoNext' : 'CanGoPrevious'];
                if (canTrack !== false || !props.CanSeek) {
                    bus.call(name, PATH, PLAYER, method, null, null,
                        Gio.DBusCallFlags.NONE, 1000, null, null);
                    return;
                }
                const offset = (method === 'Next' ? 1 : -1) * SKIP_SECONDS * 1_000_000;
                bus.call(name, PATH, PLAYER, 'Seek', new GLib.Variant('(x)', [offset]), null,
                    Gio.DBusCallFlags.NONE, 1000, null, null);
            });
    }

    _remove(name) {
        this._players.delete(name);
        for (const [owner, n] of this._owners) {
            if (n === name)
                this._owners.delete(owner);
        }
        this._onChange();
    }

    _refresh(name) {
        const bus = Gio.DBus.session;
        bus.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetNameOwner', new GLib.Variant('(s)', [name]), null, Gio.DBusCallFlags.NONE,
            1000, this._cancellable, (conn, result) => {
                try {
                    const [owner] = conn.call_finish(result).deepUnpack();
                    this._owners.set(owner, name);
                } catch (e) {
                    return;
                }
                bus.call(name, PATH, 'org.freedesktop.DBus.Properties', 'GetAll',
                    new GLib.Variant('(s)', [PLAYER]), null, Gio.DBusCallFlags.NONE, 1000,
                    this._cancellable, (c, r) => {
                        let props;
                        try {
                            [props] = c.call_finish(r).recursiveUnpack();
                        } catch (e) {
                            return;
                        }
                        const meta = props.Metadata ?? {};
                        const artist = meta['xesam:artist'];
                        this._players.set(name, {
                            status: props.PlaybackStatus ?? 'Stopped',
                            title: meta['xesam:title'] ?? '',
                            artist: Array.isArray(artist) ? artist.join(', ') : artist ?? '',
                            stamp: ++this._stamp,
                        });
                        this._onChange();
                    });
            });
    }
}
