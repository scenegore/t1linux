// Preferences in the Extensions app; the pages live in pages.js, which
// MacBook Tweaks (mbp-tweaks) shows too.

import {buildPages} from './pages.js';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class T1TouchBarPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(640, 720);
        window.search_enabled = true;
        for (const page of buildPages(settings, this.path))
            window.add(page);
    }
}
