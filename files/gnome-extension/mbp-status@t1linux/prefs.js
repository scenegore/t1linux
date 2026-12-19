// Preferences in the Extensions app; the page lives in pages.js, which
// MacBook Tweaks (mbp-tweaks) shows too.

import {buildPages} from './pages.js';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class MbpStatusPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(560, 640);
        for (const page of buildPages(settings))
            window.add(page);
    }
}
