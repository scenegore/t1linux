// Entry point. The controller does the work; see controller.js.
//
// Development: GNOME Shell caches ES modules until logout, so if a file
// `dev-current` exists here naming a subdirectory, the code is imported from
// that subdirectory instead. Deploying a new copy under a new name and
// disabling/enabling the extension then loads fresh code without logging out.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class T1TouchBarExtension extends Extension {
    enable() {
        this._active = true;
        this._load().catch(e => logError(e, 't1-touchbar: failed to start'));
    }

    disable() {
        this._active = false;
        this._controller?.disable();
        this._controller = null;
    }

    async _load() {
        let url = './controller.js';
        const marker = GLib.build_filenamev([this.path, 'dev-current']);
        if (GLib.file_test(marker, GLib.FileTest.EXISTS)) {
            const [, bytes] = Gio.File.new_for_path(marker).load_contents(null);
            const name = new TextDecoder().decode(bytes).trim();
            if (/^[\w.-]+$/.test(name))
                url = `${Gio.File.new_for_path(GLib.build_filenamev([this.path, name])).get_uri()}/controller.js`;
        }
        const {Controller} = await import(url);
        if (!this._active || this._controller)
            return;
        this._controller = new Controller(this.getSettings());
        this._controller.enable();
    }
}
