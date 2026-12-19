// Icon sets. Every Touch Bar button names a freedesktop icon (and, where the
// renderer has one, a built-in macOS-style symbol):
//   builtin  renderer symbols, the GNOME icon theme where there is none
//   system   the GNOME icon theme (St.IconTheme follows the desktop setting)
//   <name>   an installed icon theme, looked up through its index.theme
//            (Directories + Inherits), falling back to the GNOME theme
// Lookups stat a handful of candidate paths and are cached; no theme is
// ever walked as a whole.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';

import {iconThemeDirs, readIndex} from './iconthemes.js';

export class IconResolver {
    constructor() {
        this._set = 'builtin';
        this._cache = new Map();
        this._indexes = new Map();
        this._system = new St.IconTheme();
    }

    set iconSet(name) {
        if (name !== this._set) {
            this._set = name || 'builtin';
            this._cache.clear();
        }
    }

    get iconSet() {
        return this._set;
    }

    // A button's look: {symbol} for a renderer glyph, else {path, symbolic}.
    // `icon` may be a list of names: the first one the set has wins.
    resolve({symbol, icon}, size = 36) {
        if (this._set === 'builtin' && symbol)
            return {symbol};
        const found = this.findAny(icon, size);
        if (found)
            return {path: found.path, symbolic: found.name.endsWith('-symbolic')};
        return symbol ? {symbol} : null;
    }

    // The first of `names` (a name or a list) the set has, as {name, path}.
    findAny(names, size = 36) {
        for (const name of [names ?? []].flat()) {
            const path = this.lookup(name, size);
            if (path)
                return {name, path};
        }
        return null;
    }

    // A file for an icon name in the current set (GNOME theme as fallback).
    lookup(name, size = 36) {
        const key = `${this._set}:${name}:${size}`;
        if (this._cache.has(key))
            return this._cache.get(key);
        let path = null;
        if (this._set !== 'builtin' && this._set !== 'system')
            path = this._themeLookup(this._set, name, new Set());
        path ??= this._systemLookup(name, size);
        this._cache.set(key, path);
        return path;
    }

    // A file for a Gio.Icon (application icons in notifications).
    lookupGicon(gicon, size = 48) {
        if (!gicon)
            return null;
        if (gicon instanceof Gio.FileIcon)
            return gicon.get_file().get_path();
        try {
            const info = this._system.lookup_by_gicon(gicon, size, St.IconLookupFlags.FORCE_SIZE);
            return info?.get_filename() ?? null;
        } catch (e) {
            return null;
        }
    }

    _systemLookup(name, size) {
        for (const candidate of [name, name.replace(/-symbolic$/, '')]) {
            try {
                const info = this._system.lookup_icon(candidate, size, St.IconLookupFlags.FORCE_SIZE);
                const file = info?.get_filename();
                if (file)
                    return file;
            } catch (e) {
                // Try the next candidate.
            }
        }
        return null;
    }

    _index(theme) {
        if (!this._indexes.has(theme)) {
            let found = null;
            for (const base of iconThemeDirs()) {
                const index = readIndex(GLib.build_filenamev([base, theme, 'index.theme']));
                if (index) {
                    found = {...index, root: GLib.build_filenamev([base, theme])};
                    break;
                }
            }
            this._indexes.set(theme, found);
        }
        return this._indexes.get(theme);
    }

    _themeLookup(theme, name, seen) {
        if (seen.has(theme) || seen.size > 6)
            return null;
        seen.add(theme);
        const index = this._index(theme);
        if (!index)
            return null;
        const names = name.endsWith('-symbolic') ? [name, name.replace(/-symbolic$/, '')] : [name];
        for (const candidate of names) {
            for (const dir of index.dirs) {
                for (const ext of ['svg', 'png']) {
                    const path = GLib.build_filenamev([index.root, dir, `${candidate}.${ext}`]);
                    if (GLib.file_test(path, GLib.FileTest.EXISTS))
                        return path;
                }
            }
        }
        for (const parent of index.inherits) {
            if (parent === 'hicolor')
                continue;
            const path = this._themeLookup(parent, name, seen);
            if (path)
                return path;
        }
        return null;
    }
}
