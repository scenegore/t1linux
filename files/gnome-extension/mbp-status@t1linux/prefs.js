// Preferences: which readings the top bar shows.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle: subtitle ?? ''});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class MbpStatusPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(560, 640);

        const page = new Adw.PreferencesPage({title: 'Status Bar', icon_name: 'utilities-system-monitor-symbolic'});
        window.add(page);

        const power = new Adw.PreferencesGroup({
            title: 'Power',
            description: 'Read from the battery. On the charger the laptop\'s draw cannot be measured, so the bar shows ⚡ (and the charge rate while charging).',
        });
        page.add(power);
        power.add(switchRow(settings, 'show-power', 'Power draw', 'Watts, averaged over 10 seconds'));
        const percentRow = switchRow(settings, 'show-battery-percent', 'Battery percentage');
        settings.bind('show-power', percentRow, 'sensitive', Gio.SettingsBindFlags.GET);
        power.add(percentRow);

        const cpu = new Adw.PreferencesGroup({title: 'Processor'});
        page.add(cpu);
        cpu.add(switchRow(settings, 'show-cpu', 'CPU usage'));
        cpu.add(switchRow(settings, 'show-cpu-temp', 'CPU temperature'));

        const gpu = new Adw.PreferencesGroup({
            title: 'Graphics',
            description: 'iGPU = the Intel graphics, dGPU = the dedicated GPU (awake). The dedicated GPU is never woken to read it.',
        });
        page.add(gpu);
        gpu.add(switchRow(settings, 'show-gpu', 'GPU in use'));
        const gpuRows = [
            switchRow(settings, 'show-gpu-load', 'GPU load', 'Busy percentage of the GPU in use'),
            switchRow(settings, 'gpu-only-when-discrete', 'Only while the dedicated GPU is awake',
                'Hide the GPU item while only the Intel graphics run'),
            switchRow(settings, 'highlight-discrete', 'Highlight the dedicated GPU', 'Orange label while it is awake'),
        ];
        for (const row of gpuRows) {
            settings.bind('show-gpu', row, 'sensitive', Gio.SettingsBindFlags.GET);
            gpu.add(row);
        }

        const timing = new Adw.PreferencesGroup({title: 'Updates'});
        page.add(timing);
        const interval = new Adw.SpinRow({
            title: 'Update every',
            subtitle: 'Seconds',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 10, step_increment: 1}),
        });
        settings.bind('interval', interval, 'value', Gio.SettingsBindFlags.DEFAULT);
        timing.add(interval);
    }
}
