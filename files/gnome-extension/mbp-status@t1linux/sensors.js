// Reads power, CPU and GPU state from sysfs and /proc.
//
// Rule: never wake a sleeping dedicated GPU, and never keep an awake one
// awake. Of the discrete card, only its runtime PM status is read. Its load
// (gpu_busy_percent) is NOT read: amdgpu does not wake a sleeping card for it,
// but on an awake card each read marks the device busy and restarts its 5 s
// autosuspend timer, so polling every 2 s keeps the card awake forever. Its
// hwmon sensors are never touched for the same reason.
//
// No GNOME Shell imports here, so the file can be tested with plain gjs.

import GLib from 'gi://GLib';

const decoder = new TextDecoder();
const INTEGRATED_DRIVERS = ['i915', 'xe'];
const DISCRETE_DRIVERS = ['amdgpu', 'radeon', 'nouveau', 'nvidia'];
const POWER_WINDOW_US = 10 * 1000 * 1000; // battery draw averaged over 10 s

export function readText(path) {
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        return ok ? decoder.decode(bytes).trim() : null;
    } catch {
        return null;
    }
}

function readNumber(path) {
    const text = readText(path);
    if (text === null || text === '')
        return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
}

function listDir(path) {
    const names = [];
    try {
        const dir = GLib.Dir.open(path, 0);
        let name;
        while ((name = dir.read_name()) !== null)
            names.push(name);
        dir.close();
    } catch {
        // missing directory: nothing to list
    }
    return names.sort();
}

function driverOf(devicePath) {
    try {
        return GLib.path_get_basename(GLib.file_read_link(`${devicePath}/driver`));
    } catch {
        return null;
    }
}

function findPowerSupplies() {
    let battery = null;
    let mains = null;
    for (const name of listDir('/sys/class/power_supply')) {
        const path = `/sys/class/power_supply/${name}`;
        const type = readText(`${path}/type`);
        if (type === 'Battery' && !battery && readText(`${path}/scope`) !== 'Device')
            battery = path;
        else if (type === 'Mains' && !mains)
            mains = path;
    }
    return {battery, mains};
}

function findHwmon(wanted) {
    for (const name of listDir('/sys/class/hwmon')) {
        const path = `/sys/class/hwmon/${name}`;
        if (readText(`${path}/name`) === wanted)
            return path;
    }
    return null;
}

function firstExisting(paths) {
    return paths.find(p => GLib.file_test(p, GLib.FileTest.EXISTS)) ?? null;
}

function findGpus() {
    let integrated = null;
    let discrete = null;
    for (const name of listDir('/sys/class/drm')) {
        if (!/^card\d+$/.test(name))
            continue;
        const card = `/sys/class/drm/${name}`;
        const device = `${card}/device`;
        const driver = driverOf(device);
        if (INTEGRATED_DRIVERS.includes(driver) && !integrated) {
            integrated = {
                driver,
                rc6: firstExisting([`${card}/gt/gt0/rc6_residency_ms`, `${card}/power/rc6_residency_ms`]),
                freq: firstExisting([`${card}/gt/gt0/rps_act_freq_mhz`, `${card}/gt_act_freq_mhz`]),
            };
        } else if (DISCRETE_DRIVERS.includes(driver) && !discrete) {
            discrete = {driver, device};
        }
    }
    return {integrated, discrete};
}

export class Sensors {
    constructor() {
        const {battery, mains} = findPowerSupplies();
        this._battery = battery;
        this._mains = mains;
        this._coretemp = findHwmon('coretemp') ?? findHwmon('k10temp');
        this._smc = findHwmon('applesmc');
        const {integrated, discrete} = findGpus();
        this._igpu = integrated;
        this._dgpu = discrete;
        this._cpuPrev = null;
        this._rc6Prev = null;
        this._powerSamples = [];
        this._powerState = null;
    }

    get hasDiscreteGpu() {
        return this._dgpu !== null;
    }

    sample() {
        const now = GLib.get_monotonic_time();
        return {
            power: this._samplePower(now),
            cpu: this._sampleCpu(),
            cpuTemp: this._sampleCpuTemp(),
            igpu: this._sampleIntegrated(now),
            dgpu: this._sampleDiscrete(),
            fans: this._sampleFans(),
            memory: this._sampleMemory(),
            health: this._sampleHealth(),
        };
    }

    // Fan speeds from the Apple SMC (rpm, with the SMC's min/max).
    _sampleFans() {
        if (!this._smc)
            return [];
        const fans = [];
        for (let i = 1; i <= 4; i++) {
            const rpm = readNumber(`${this._smc}/fan${i}_input`);
            if (rpm === null)
                break;
            fans.push({
                label: readText(`${this._smc}/fan${i}_label`) || `Fan ${i}`,
                rpm,
                min: readNumber(`${this._smc}/fan${i}_min`),
                max: readNumber(`${this._smc}/fan${i}_max`),
            });
        }
        return fans;
    }

    // Used memory = total - available (like `free`), in bytes.
    _sampleMemory() {
        const text = readText('/proc/meminfo');
        if (!text)
            return null;
        const kb = key => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? NaN) * 1024;
        const total = kb('MemTotal');
        const available = kb('MemAvailable');
        const swapTotal = kb('SwapTotal');
        const swapFree = kb('SwapFree');
        if (!Number.isFinite(total) || !Number.isFinite(available))
            return null;
        return {
            total, used: total - available,
            swapUsed: Number.isFinite(swapTotal) && Number.isFinite(swapFree) ? swapTotal - swapFree : null,
        };
    }

    // Battery wear: full charge vs design, and the cycle count.
    _sampleHealth() {
        if (!this._battery)
            return null;
        const full = readNumber(`${this._battery}/charge_full`) ?? readNumber(`${this._battery}/energy_full`);
        const design = readNumber(`${this._battery}/charge_full_design`) ?? readNumber(`${this._battery}/energy_full_design`);
        return {
            percent: full && design ? clampPercent(100 * full / design) : null,
            cycles: readNumber(`${this._battery}/cycle_count`),
        };
    }

    // state: discharging | charging | full | unknown; watts averaged over 10 s.
    _samplePower(now) {
        if (!this._battery)
            return null;
        const status = readText(`${this._battery}/status`) ?? 'Unknown';
        const capacity = readNumber(`${this._battery}/capacity`);
        const onMains = this._mains ? readNumber(`${this._mains}/online`) === 1 : false;
        let state;
        if (status === 'Discharging')
            state = 'discharging';
        else if (status === 'Charging')
            state = 'charging';
        else if (status === 'Full' || (onMains && status === 'Not charging'))
            state = 'full';
        else
            state = 'unknown';

        let watts = null;
        const powerNow = readNumber(`${this._battery}/power_now`);
        if (powerNow)
            watts = Math.abs(powerNow) / 1e6;
        else {
            const current = readNumber(`${this._battery}/current_now`);
            const voltage = readNumber(`${this._battery}/voltage_now`);
            if (current && voltage)
                watts = Math.abs(current * voltage) / 1e12;
        }

        if (state !== this._powerState)
            this._powerSamples = [];
        this._powerState = state;
        if (watts !== null)
            this._powerSamples.push([now, watts]);
        while (this._powerSamples.length > 1 && now - this._powerSamples[0][0] > POWER_WINDOW_US)
            this._powerSamples.shift();
        const average = this._powerSamples.length
            ? this._powerSamples.reduce((sum, [, w]) => sum + w, 0) / this._powerSamples.length
            : null;

        let minutesLeft = null;
        if (state === 'discharging') {
            const energy = readNumber(`${this._battery}/energy_now`);
            if (energy && average)
                minutesLeft = Math.round(energy / 1e6 / average * 60);
        }
        return {state, watts: average, capacity, minutesLeft};
    }

    _sampleCpu() {
        const stat = readText('/proc/stat');
        const line = stat?.split('\n', 1)[0];
        if (!line?.startsWith('cpu '))
            return null;
        const fields = line.trim().split(/\s+/).slice(1, 9).map(Number);
        const idle = fields[3] + (fields[4] || 0);
        const total = fields.reduce((a, b) => a + (b || 0), 0);
        const prev = this._cpuPrev;
        this._cpuPrev = {idle, total};
        if (!prev || total <= prev.total)
            return null;
        return clampPercent(100 * (1 - (idle - prev.idle) / (total - prev.total)));
    }

    _sampleCpuTemp() {
        if (!this._coretemp)
            return null;
        const milli = readNumber(`${this._coretemp}/temp1_input`);
        return milli === null ? null : milli / 1000;
    }

    // Load = share of time the GT was not in RC6 (its sleep state).
    _sampleIntegrated(now) {
        if (!this._igpu)
            return null;
        const mhz = this._igpu.freq ? readNumber(this._igpu.freq) : null;
        let busy = null;
        if (this._igpu.rc6) {
            const rc6 = readNumber(this._igpu.rc6);
            const prev = this._rc6Prev;
            this._rc6Prev = rc6 === null ? null : {rc6, now};
            if (prev && rc6 !== null && now > prev.now)
                busy = clampPercent(100 * (1 - (rc6 - prev.rc6) / ((now - prev.now) / 1000)));
        }
        return {busy, mhz};
    }

    _sampleDiscrete() {
        if (!this._dgpu)
            return null;
        const status = readText(`${this._dgpu.device}/power/runtime_status`);
        // "unsupported" means no runtime PM: the card is always on.
        const active = status === 'active' || status === 'resuming' || status === 'unsupported';
        return {active, status, busy: null};
    }
}

function clampPercent(value) {
    return Math.max(0, Math.min(100, value));
}
