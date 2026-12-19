// A small history graph (sparkline) for the menu: the last N samples as a
// filled line, scaled to a fixed range or to the largest sample seen.

import GObject from 'gi://GObject';
import St from 'gi://St';

export const History = class {
    constructor(length) {
        this.length = length;
        this.values = [];
    }

    push(value) {
        this.values.push(value ?? null);
        if (this.values.length > this.length)
            this.values.shift();
    }
};

export const Sparkline = GObject.registerClass(
class Sparkline extends St.DrawingArea {
    // max: fixed top of the scale, or null to fit the data.
    _init({history, max = null, color = [0.42, 0.67, 1.0]} = {}) {
        super._init({style_class: 'mbp-status-graph', width: 132, height: 26});
        this._history = history;
        this._max = max;
        this._color = color;
    }

    vfunc_repaint() {
        const cr = this.get_context();
        const [w, h] = this.get_surface_size();
        const values = this._history.values;
        const known = values.filter(v => v !== null);
        if (known.length < 2) {
            cr.$dispose();
            return;
        }
        const top = this._max ?? (Math.max(...known) * 1.15 || 1);
        const n = this._history.length;
        const step = w / (n - 1);
        const x0 = w - (values.length - 1) * step;
        const y = v => h - 1 - Math.max(0, Math.min(1, v / top)) * (h - 2);
        const [r, g, b] = this._color;

        // filled area
        let started = false;
        values.forEach((v, i) => {
            if (v === null)
                return;
            const x = x0 + i * step;
            if (!started) {
                cr.moveTo(x, h);
                started = true;
            }
            cr.lineTo(x, y(v));
        });
        cr.lineTo(w, h);
        cr.closePath();
        cr.setSourceRGBA(r, g, b, 0.22);
        cr.fill();

        // line
        started = false;
        values.forEach((v, i) => {
            if (v === null)
                return;
            const x = x0 + i * step;
            if (started)
                cr.lineTo(x, y(v));
            else
                cr.moveTo(x, y(v));
            started = true;
        });
        cr.setSourceRGBA(r, g, b, 0.95);
        cr.setLineWidth(1.5);
        cr.stroke();
        cr.$dispose();
    }
});
