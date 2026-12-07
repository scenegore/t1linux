// Socket client for the t1bridge renderer's desktop scene protocol.
//
// The renderer listens on $XDG_RUNTIME_DIR/t1bridge/touchbar.sock and sends
// one JSON "hello" line (panel width, height, and `left`, where the area
// after Escape starts), then input events. We send tiles and scenes.
// Reconnects when the socket appears (directory monitor) and with a slow
// backoff timer as a fallback, so an idle disconnected client costs nothing.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const RETRY_MIN_S = 2;
const RETRY_MAX_S = 60;

export class SceneLink {
    constructor({onHello, onEvent, onDisconnect}) {
        this._onHello = onHello;
        this._onEvent = onEvent;
        this._onDisconnect = onDisconnect;
        this._dir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 't1bridge']);
        this._path = GLib.build_filenamev([this._dir, 'touchbar.sock']);
        this._connection = null;
        this._connecting = false;
        this._retryId = 0;
        this._retryDelay = RETRY_MIN_S;
        this._queue = [];
        this._writing = false;
        this._cancellable = null;
        this._monitor = null;
        this._encoder = new TextEncoder();
    }

    start() {
        this._cancellable = new Gio.Cancellable();
        this._watchDirectory();
        this._connect();
    }

    stop() {
        this._cancellable?.cancel();
        this._cancellable = null;
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }
        this._monitor?.cancel();
        this._monitor = null;
        this._closeConnection();
    }

    get connected() {
        return this._connection !== null;
    }

    send(message) {
        if (!this._connection)
            return;
        this._queue.push(this._encoder.encode(`${JSON.stringify(message)}\n`));
        this._flush();
    }

    _watchDirectory() {
        // The directory may not exist before the renderer first starts.
        const dir = Gio.File.new_for_path(this._dir);
        try {
            this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitor.connect('changed', (_m, file, _other, event) => {
                if (file.get_path() === this._path &&
                    event === Gio.FileMonitorEvent.CREATED && !this._connection)
                    this._connect();
            });
        } catch (e) {
            this._monitor = null;
        }
    }

    _connect() {
        if (this._connection || this._connecting || !this._cancellable)
            return;
        if (this._retryId) {
            GLib.source_remove(this._retryId);
            this._retryId = 0;
        }
        this._connecting = true;
        const client = new Gio.SocketClient();
        const address = Gio.UnixSocketAddress.new(this._path);
        client.connect_async(address, this._cancellable, (source, result) => {
            this._connecting = false;
            let connection;
            try {
                connection = source.connect_finish(result);
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    this._scheduleRetry();
                return;
            }
            if (!this._monitor)
                this._watchDirectory();
            this._retryDelay = RETRY_MIN_S;
            this._connection = connection;
            this._input = new Gio.DataInputStream({
                base_stream: connection.get_input_stream(),
            });
            this._output = connection.get_output_stream();
            this._readLine();
        });
    }

    _scheduleRetry() {
        if (this._retryId || !this._cancellable)
            return;
        this._retryId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, this._retryDelay, () => {
            this._retryId = 0;
            this._connect();
            return GLib.SOURCE_REMOVE;
        });
        this._retryDelay = Math.min(this._retryDelay * 2, RETRY_MAX_S);
    }

    _readLine() {
        const input = this._input;
        input.read_line_async(GLib.PRIORITY_DEFAULT, this._cancellable, (stream, result) => {
            if (input !== this._input)
                return;
            let line;
            try {
                [line] = stream.read_line_finish_utf8(result);
            } catch (e) {
                line = null;
            }
            if (line === null) {
                this._lost();
                return;
            }
            try {
                const message = JSON.parse(line);
                if (message.type === 'hello')
                    this._onHello(message);
                else
                    this._onEvent(message);
            } catch (e) {
                logError(e, 't1-touchbar: bad renderer message');
            }
            this._readLine();
        });
    }

    _flush() {
        if (this._writing || !this._connection || this._queue.length === 0)
            return;
        this._writing = true;
        const bytes = this._queue.shift();
        const output = this._output;
        output.write_all_async(bytes, GLib.PRIORITY_DEFAULT, this._cancellable, (stream, result) => {
            this._writing = false;
            if (output !== this._output)
                return;
            try {
                stream.write_all_finish(result);
            } catch (e) {
                this._lost();
                return;
            }
            this._flush();
        });
    }

    _lost() {
        this._closeConnection();
        this._onDisconnect();
        this._scheduleRetry();
    }

    _closeConnection() {
        const connection = this._connection;
        this._connection = null;
        this._input = null;
        this._output = null;
        this._queue = [];
        this._writing = false;
        try {
            connection?.close(null);
        } catch (e) {
            // Already closed.
        }
    }
}
