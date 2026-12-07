// Icon theme discovery shared by the extension and its preferences (GLib and
// Gio only: the preferences run in a GTK process without St).

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export function iconThemeDirs() {
    return [
        GLib.build_filenamev([GLib.get_home_dir(), '.icons']),
        GLib.build_filenamev([GLib.get_user_data_dir(), 'icons']),
        ...GLib.get_system_data_dirs().map(d => GLib.build_filenamev([d, 'icons'])),
    ];
}

// Installed icon themes (not cursor-only ones), for the preferences.
export function listIconThemes() {
    const found = new Map();
    for (const base of iconThemeDirs()) {
        let children;
        try {
            children = Gio.File.new_for_path(base).enumerate_children('standard::name',
                Gio.FileQueryInfoFlags.NONE, null);
        } catch (e) {
            continue;
        }
        let info;
        while ((info = children.next_file(null))) {
            const id = info.get_name();
            if (found.has(id) || id === 'hicolor' || id === 'default' || id === 'locolor')
                continue;
            const index = readIndex(GLib.build_filenamev([base, id, 'index.theme']));
            if (index?.dirs.length)
                found.set(id, index.name || id);
        }
        children.close(null);
    }
    return [...found].sort((a, b) => a[1].localeCompare(b[1]));
}

export function readIndex(path) {
    const key = new GLib.KeyFile();
    try {
        key.load_from_file(path, GLib.KeyFileFlags.NONE);
    } catch (e) {
        return null;
    }
    const get = name => {
        try {
            return key.get_string('Icon Theme', name);
        } catch (e) {
            return '';
        }
    };
    const dirs = get('Directories').split(',').concat(get('ScaledDirectories').split(','))
        .map(d => d.trim()).filter(Boolean);
    const sizeOf = dir => {
        try {
            if (key.get_string(dir, 'Type') === 'Scalable')
                return 1000;
            return key.get_integer(dir, 'Size');
        } catch (e) {
            return 0;
        }
    };
    // Scalable first, then larger fixed sizes; never tiny ones.
    const ordered = [...new Set(dirs)].map(d => [d, sizeOf(d)])
        .filter(([, size]) => size === 0 || size >= 16)
        .sort((a, b) => b[1] - a[1]).map(([d]) => d);
    return {
        name: get('Name'),
        dirs: ordered,
        inherits: get('Inherits').split(',').map(t => t.trim()).filter(Boolean),
    };
}
