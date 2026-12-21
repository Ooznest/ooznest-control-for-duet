// Job Control Module
// Handles G-code streaming, job progress, pause/resume/stop

class JobController {
    constructor() {
        this.gcodeStreamer = {
            lines: [],
            index: 0,
            active: false,
            paused: false,
            waitingMTC: false,
            pending: []
        };
        this.apiJob = { id: 0, state: 'idle', error: null };
        this.jobStartTime = 0;
        this.sdJobActive = false;
        this._elapsedTimer = null;
        this._alarmUnlockTimer = null;

        this.setupEventListeners();
    }

    getApiStatus() {
        return { ...this.apiJob, active: this._hasActiveJob(), paused: this.gcodeStreamer.paused,
            connected: !!window.ws?.isConnected, machineStatus: window.droHandler?.status,
            currentLine: this.gcodeStreamer.index, totalLines: this.gcodeStreamer.lines.length };
    }

    async handleApiCommand(action, args = {}) {
        if (action === 'status') return this.getApiStatus();
        if (args.jobId !== undefined && args.jobId !== this.apiJob.id) throw new Error('Job changed; refusing to control a different job');
        if (!window.ws?.isConnected) throw new Error('Controller is disconnected');
        if (['load', 'run', 'command'].includes(action)) {
            if (this._hasActiveJob()) throw new Error('A job is already active');
            if (window.droHandler?.status !== 'Idle' && !(action === 'command' && /^\$(?:X|H[XYZA]?)$/i.test(args.line) && window.droHandler?.status === 'Alarm')) throw new Error('Controller must be Idle; resolve alarms or holds first');
            if (window.ws._ackRequest || !this._getFlow()?.isDrained()) throw new Error('Controller has pending commands');
        }
        switch (action) {
            case 'load':
                if (typeof args.content !== 'string' || !args.content.trim() || args.content.includes('\0')) throw new Error('A non-empty G-code program is required');
                window.loadGCode(args.content, typeof args.filename === 'string' ? args.filename : 'api-job.gcode');
                this.apiJob = { id: this.apiJob.id, state: 'loaded', error: null };
                break;
            case 'run':
                if (!window.currentGCodeContent?.trim()) throw new Error('No G-code loaded');
                this.runCurrentJob({ api: true });
                break;
            case 'pause':
            case 'resume':
                if (!this._hasActiveJob()) throw new Error('No active job');
                if (this.gcodeStreamer.waitingMTC && action === 'resume') throw new Error('Complete the tool-change workflow before resuming');
                if (this.gcodeStreamer.paused !== (action === 'pause')) {
                    this.pauseJob();
                    if (action === 'resume') this.advanceGCodeStream();
                }
                break;
            case 'stop':
                if (this._hasActiveJob()) this.stopJob({ api: true });
                break;
            case 'command': {
                if (typeof args.line !== 'string' || !args.line.trim() || /[\x00-\x1f\x7f]/.test(args.line)) throw new Error('One command line is required');
                const reply = await window.ws.sendCommandWithAck(args.line);
                if (reply.response !== 'ok') throw new Error(reply.response || 'Controller rejected command');
                return reply;
            }
            default: throw new Error('Unknown job action');
        }
        return this.getApiStatus();
    }

    handleApiStatus(line) {
        if (!this.apiJob.remote || !this.gcodeStreamer.active) return;
        if (/^(Grbl|grblHAL)/i.test(line)) {
            this.abortGCodeStream('Controller reset; job interrupted', 'controller_reset');
        } else if (/^<Alarm(?:[|:>])/.test(line)) {
            this.abortGCodeStream('Controller alarm', 'alarm');
            window.ws.sendRealtime('\x18');
        } else if (this.gcodeStreamer.awaitingIdle && /^<Idle[|>]/.test(line)) {
            this.finishGCodeStream();
        }
    }

    _hasActiveJob() {
        return this.gcodeStreamer.active || this.sdJobActive;
    }

    _getFlow() {
        const ws = window.ws;
        if (!ws) return null;
        return ws.type === 'webserial' ? ws.webSerial : ws.flowControl;
    }

    _updateBufferUI() {
        const flow = this._getFlow();
        if (!flow || !flow.sentBuffer) return;
        const bufSize = flow.rxBufSize || 128;
        const used = flow.sentBuffer.reduce((s, l) => s + l.length, 0);
        const pct = bufSize > 1 ? (Math.min(used, bufSize - 1) / (bufSize - 1)) * 100 : 0;
        const bar = document.getElementById('job-buffer-bar');
        if (bar) bar.style.width = `${pct}%`;
    }

    _resetStreamState() {
        this.gcodeStreamer.lines = [];
        this.gcodeStreamer.index = 0;
        this.gcodeStreamer.active = false;
        this.gcodeStreamer.paused = false;
        this.gcodeStreamer.waitingMTC = false;
        this.gcodeStreamer.pending = [];
        this.gcodeStreamer.awaitingIdle = false;
    }

    _dequeuePending() {
        return this.gcodeStreamer.pending.shift() || null;
    }

    setupEventListeners() {
        // Listen for alarm being cleared (state transition Alarm -> Idle)
        window.addEventListener('machine-alarm-cleared', () => {
            if (this.gcodeStreamer.active) {
                this.abortGCodeStream('Alarm cleared', 'alarm');
            } else {
                this.resetJobUI();
            }
        });

        window.addEventListener('sd-status', (e) => {
            const { pct, filename } = e.detail;

            if (!this.sdJobActive && !this.gcodeStreamer.active) {
                this.sdJobActive = true;
                this.gcodeStreamer.paused = false;
                this.startJobUI();
                window.appAnalytics?.('job started', { source: 'sd' });
                window.term.writeln('\x1b[35m[SD Job] Detected active SD print.\x1b[0m');
            }

            if (this.sdJobActive) {
                if (window.ws.duet) {
                    const pauseButton = document.getElementById('pause-job-btn');
                    const paused = window.ws.duetState === 'A';
                    const label = paused ? 'Resume' : 'Pause';
                    if (pauseButton && pauseButton.textContent.trim() !== label) {
                        pauseButton.innerHTML = `<i data-lucide="${paused ? 'play' : 'pause'}" class="text-lg"></i> ${label}`;
                        window.lucide?.createIcons();
                    }
                }
                this.updateJobProgressUI(pct, filename ? `File: ${filename}` : 'Standard Job');
            }
        });

        window.addEventListener('sd-job-complete', () => {
            if (this.sdJobActive) {
                // The controller's idle status cannot establish successful completion.
                window.appAnalytics?.('SD job returned idle', { source: 'sd' });
                window.term.writeln('\x1b[32m[SD Job] Complete/Idle.\x1b[0m');
                this.resetJobUI();
                const pauseBtn = document.getElementById('pause-job-btn');
                if (pauseBtn && pauseBtn.innerText.includes('Resume')) {
                    pauseBtn.innerHTML = '<i data-lucide="pause" style="width:14px;height:14px"></i> Pause';
                    pauseBtn.className = 'overlay-btn !bg-yellow-100 !text-yellow-800 border-yellow-300 shadow-lg';
                }
            }
        });
    }

    runCurrentJob({ api = false, confirmed = false } = {}) {
        if (!window.ws || !window.ws.isConnected) {
            if (window.showToast) window.showToast('Cannot run job - not connected', 'plug-zap', 'error');
            return;
        }
        if (!window.currentGCodeContent || this.gcodeStreamer.active) {
            window.reporter.showAlert('No G-Code', 'No G-Code loaded in the viewer to run!');
            return;
        }

        const start = () => {
            if (!window.ws.isConnected || this.gcodeStreamer.active) return;
            this._resetStreamState();
            this.apiJob = { id: this.apiJob.id + 1, state: 'running', error: null, remote: api };
            this.gcodeStreamer.lines = window.currentGCodeContent
                .split('\n')
                .map((line, idx) => ({
                    command: line.trim(),
                    sourceLine: idx + 1
                }))
                .filter(entry => entry.command.length > 0)
                .map((entry, streamIndex) => ({ ...entry, streamIndex }));
            this.gcodeStreamer.active = true;

            const rj = document.getElementById('run-job-btn');
            rj.classList.add('hidden');
            rj.querySelector('div:last-child')?.classList.add('hidden');
            const jac = document.getElementById('job-active-controls');
            if (jac) {
                jac.classList.remove('hidden');
                jac.classList.add('flex');
            }

            document.getElementById('job-progress-overlay').classList.remove('hidden');
            this.jobStartTime = Date.now();
            const lineCount = this.gcodeStreamer.lines.length;
            window.appAnalytics?.('job started', {
                source: 'stream',
                line_count_band: lineCount < 1000 ? 'under 1k' : lineCount < 10000 ? '1k–10k' : '10k+'
            });

            window.term.writeln('\x1b[35m[Job Stream] Starting...\x1b[0m');

            if (window.ws.backendWs) {
                window.ws.backendWs.send(JSON.stringify({
                    type: 'updateJob',
                    active: true,
                    currentLine: 0,
                    totalLines: this.gcodeStreamer.lines.length,
                    pct: 0
                }));
            }

            this.advanceGCodeStream();
        };
        if (api || confirmed) start();
        else window.reporter.showConfirm('Run Job', 'Are you sure you want to run the job currently loaded in the 3D viewer?', start);
    }

    pauseJob() {
        if (!this._hasActiveJob()) return;
        const btn = document.getElementById('pause-job-btn');
        if (!btn) return;
        if (window.ws.duet) {
            const resuming = window.ws.duetState === 'A';
            window.appAnalytics?.('job control requested', { source: 'sd', action: resuming ? 'resume' : 'pause' });
            window.ws.sendRealtime(resuming ? '~' : '!');
            return;
        }
        this.gcodeStreamer.paused = !this.gcodeStreamer.paused;
        window.appAnalytics?.('job control requested', {
            source: this.sdJobActive ? 'sd' : 'stream',
            action: this.gcodeStreamer.paused ? 'pause' : 'resume'
        });

        if (this.gcodeStreamer.paused) {
            window.ws.sendRealtime('!');
            btn.innerHTML = '<i data-lucide="play" style="width:14px;height:14px"></i> Resume';
            btn.classList.replace('!bg-yellow-100', '!bg-green-100');
            btn.classList.replace('!text-yellow-800', '!text-green-800');
            btn.classList.replace('border-yellow-300', 'border-green-300');
            window.term.writeln(this.sdJobActive
                ? '\x1b[33m[SD Job] Paused.\x1b[0m'
                : '\x1b[33m[Job Stream] Paused.\x1b[0m');
        } else {
            window.ws.sendRealtime('~');
            btn.innerHTML = '<i data-lucide="pause" style="width:14px;height:14px"></i> Pause';
            btn.classList.replace('!bg-green-100', '!bg-yellow-100');
            btn.classList.replace('!text-green-800', '!text-yellow-800');
            btn.classList.replace('border-green-300', 'border-yellow-300');
            window.term.writeln(this.sdJobActive
                ? '\x1b[32m[SD Job] Resuming...\x1b[0m'
                : '\x1b[32m[Job Stream] Resuming...\x1b[0m');
        }
    }

    async recoverDuetJob() {
        const ws = window.ws;
        const duet = ws.duet;
        if (!duet || ws.duetState !== 'I' || this._hasActiveJob()) return;
        try {
            let first = 0;
            let found = false;
            do {
                const page = await duet.call('filelist', { dir: '0:/sys', first });
                if (ws.duet !== duet) return;
                found = page.files.some(file => file.name === 'resurrect.g' && file.type === 'f');
                if (found || !page.next) break;
                if (page.next <= first) throw new Error('Invalid Duet file list continuation');
                first = page.next;
            } while (true);
            if (!found) {
                window.reporter.showAlert('Power Loss Resume', 'The Duet has no saved recovery file.');
                return;
            }
            if (ws.duet !== duet) return;
            window.reporter.showConfirm('Power Loss Resume',
                'Resume the saved job? The controller may move the machine and restart the spindle.', async () => {
                    if (ws.duet !== duet || ws.duetState !== 'I' || this._hasActiveJob()) return;
                    try {
                        window.appAnalytics?.('job recovery requested', { source: 'sd' });
                        await duet.send('M916');
                        window.appAnalytics?.('job recovery response', { source: 'sd', outcome: 'command_accepted' });
                    } catch (error) {
                        window.appAnalytics?.('job recovery response', { source: 'sd', outcome: 'command_failed' });
                        ws.emit('error', error);
                    }
                });
        } catch (error) {
            ws.emit('error', error);
        }
    }

    stopJob({ api = false } = {}) {
        if (!this._hasActiveJob()) return;
        const duet = window.ws.duet;
        if (duet) {
            window.reporter.showConfirm('Stop Job', 'Stop the paused SD job?', async () => {
                try {
                    if (window.ws.duet !== duet) return;
                    const status = await duet.call('status', { type: 1 });
                    if (window.ws.duet !== duet) return;
                    if (status.status !== 'A') {
                        window.showToast?.('Pause the job before stopping it.', 'triangle-alert', 'error');
                        return;
                    }
                    await window.ws.sendCommand('M0 H1');
                } catch (error) {
                    window.term.writeln(error.message);
                }
            });
            return;
        }
        const stop = () => {
            window.ws.sendRealtime('\x18');
            if (this.gcodeStreamer.active) {
                this.abortGCodeStream('User Stopped', 'operator_stop');
            } else {
                if (this.sdJobActive) window.appAnalytics?.('job aborted', { source: 'sd', reason: 'operator_stop' });
                this.sdJobActive = false;
                this.gcodeStreamer.paused = false;
                this.resetJobUI();
                window.term.writeln('\x1b[31m[SD Job] Stopped by user.\x1b[0m');
            }
        };
        if (api) stop();
        else window.reporter.showConfirm('Stop Job', 'Stop Job? This will reset the machine.', stop);
    }

    advanceGCodeStream() {
        if (!this.gcodeStreamer.active || this.gcodeStreamer.paused) return;

        const flow = this._getFlow();
        if (!flow) {
            console.warn('advanceGCodeStream: flow is undefined - sending without limit!');
        }
        let sentAny = false;

        while (this.gcodeStreamer.index < this.gcodeStreamer.lines.length) {
            const entry = this.gcodeStreamer.lines[this.gcodeStreamer.index];
            const line = entry.command;
            const canSend = flow ? flow.canSend(line) : false;
            if (flow && !canSend) break;

            this.gcodeStreamer.pending.push(entry);
            window.ws.sendCommand(line);
            this.gcodeStreamer.index++;
            sentAny = true;
        }

        if (sentAny) {
            this._updateBufferUI();
            const pct = Math.round((this.gcodeStreamer.index / this.gcodeStreamer.lines.length) * 100);
            const label = `Line ${this.gcodeStreamer.index} of ${this.gcodeStreamer.lines.length}`;
            this.updateJobProgressUI(pct, label);

            if (window.ws.backendWs) {
                window.ws.backendWs.send(JSON.stringify({
                    type: 'updateJob',
                    active: true,
                    currentLine: this.gcodeStreamer.index,
                    totalLines: this.gcodeStreamer.lines.length,
                    pct
                }));
            }
        }
    }

    _checkStreamComplete() {
        if (this.gcodeStreamer.index < this.gcodeStreamer.lines.length) return;
        const flow = this._getFlow();
        if (!flow || flow.isDrained()) {
            this._updateBufferUI();
            if (this.apiJob.remote) {
                if (!this.gcodeStreamer.awaitingIdle) {
                    this.gcodeStreamer.awaitingIdle = true;
                    window.ws.sendRealtime('?');
                }
            } else this.finishGCodeStream();
        }
    }

    finishGCodeStream() {
        this.apiJob.state = 'completed';
        if (this.gcodeStreamer.active) window.appAnalytics?.(this.apiJob.remote ? 'job completed' : 'job stream finished', {
            source: 'stream', completion_basis: this.apiJob.remote ? 'controller_idle_after_stream' : 'stream_acknowledged'
        });
        this._resetStreamState();
        window.term.writeln('\x1b[32m[Job Stream] Complete.\x1b[0m');
        this.resetJobUI();

        if (window.ws.backendWs) {
            window.ws.backendWs.send(JSON.stringify({ type: 'updateJob', active: false }));
        }
    }

    abortGCodeStream(error, reason = 'stream_error') {
        this.apiJob.state = reason === 'operator_stop' ? 'stopped' : 'failed';
        this.apiJob.error = String(error);
        if (this.gcodeStreamer.active) window.appAnalytics?.('job aborted', { source: 'stream', reason });
        this._resetStreamState();
        window.term.writeln(`\x1b[31m[Job Stream] Aborted: ${error}\x1b[0m`);
        this.resetJobUI();

        const backend = window.ws.backendWs;
        if (backend && backend.readyState === WebSocket.OPEN) {
            backend.send(JSON.stringify({ type: 'updateJob', active: false }));
        }
    }

    handleDisconnect() {
        clearTimeout(this._alarmUnlockTimer);
        this._alarmUnlockTimer = null;
        if (this.gcodeStreamer.active) {
            this.abortGCodeStream('Connection lost', 'connection_lost');
        }
        if (this.sdJobActive) {
            window.appAnalytics?.('job observation lost', { source: 'sd' });
            this.resetJobUI();
        }
    }

    resetJobUI() {
        document.getElementById('job-progress-overlay').classList.add('hidden');
        document.getElementById('job-progress-bar').style.width = '0%';
        document.getElementById('job-progress-pct').textContent = '0%';
        document.getElementById('job-progress-line').textContent = 'Line 0 of 0';
        document.getElementById('job-progress-time').textContent = 'Elapsed: 0:00';

        document.getElementById('run-job-btn').classList.remove('hidden');
        const jac2 = document.getElementById('job-active-controls');
        if (jac2) {
            jac2.classList.add('hidden');
            jac2.classList.remove('flex');
        }
        const btn = document.getElementById('pause-job-btn');
        if (btn) {
            btn.innerHTML = '<i data-lucide="pause" style="width:14px;height:14px"></i> Pause';
            btn.className = 'overlay-btn !bg-yellow-100 !text-yellow-800 border-yellow-300 shadow-lg';
        }

        const bufBar = document.getElementById('job-buffer-bar');
        if (bufBar) bufBar.style.width = '0%';

        if (this._elapsedTimer) {
            clearInterval(this._elapsedTimer);
            this._elapsedTimer = null;
        }
        this.sdJobActive = false;
    }

    startJobUI() {
        document.getElementById('run-job-btn').classList.add('hidden');
        const jac3 = document.getElementById('job-active-controls');
        if (jac3) {
            jac3.classList.remove('hidden');
            jac3.classList.add('flex');
        }
        document.getElementById('job-progress-overlay').classList.remove('hidden');
        this.jobStartTime = Date.now();
        if (this._elapsedTimer) clearInterval(this._elapsedTimer);
        this._elapsedTimer = setInterval(() => {
            if (!this.gcodeStreamer.active && !this.sdJobActive) return;
            const elapsed = Math.floor((Date.now() - this.jobStartTime) / 1000);
            const minutes = Math.floor(elapsed / 60);
            const seconds = elapsed % 60;
            const el = document.getElementById('job-progress-time');
            if (el) el.textContent = `Elapsed: ${minutes}:${seconds.toString().padStart(2, '0')}`;
        }, 1000);
    }

    updateJobProgressUI(pct, label) {
        document.getElementById('job-progress-bar').style.width = `${pct}%`;
        document.getElementById('job-progress-pct').textContent = `${pct}%`;
        document.getElementById('job-progress-line').textContent = label;

        const elapsed = Math.floor((Date.now() - this.jobStartTime) / 1000);
        const minutes = Math.floor(elapsed / 60);
        const seconds = elapsed % 60;
        document.getElementById('job-progress-time').textContent = `Elapsed: ${minutes}:${seconds.toString().padStart(2, '0')}`;
    }

    processLine(line) {
        if (!this.gcodeStreamer.active) return false;

        if (line.toLowerCase().startsWith('alarm:')) {
            this._updateBufferUI();
            this._dequeuePending();
            this.abortGCodeStream(line, 'alarm');
            if (window.ws) {
                window.ws.sendRealtime('\x18');
                clearTimeout(this._alarmUnlockTimer);
                if (!this.apiJob.remote) this._alarmUnlockTimer = setTimeout(() => {
                    this._alarmUnlockTimer = null;
                    window.ws.sendCommand('$X');
                }, 3000);
            }
            return true;
        }

        if (line === 'ok') {
            this._updateBufferUI();
            this._dequeuePending();
            this.advanceGCodeStream();
            this._checkStreamComplete();
            return true;
        }

        if (line.toLowerCase().startsWith('error:')) {
            this._updateBufferUI();
            const relatedEntry = this._dequeuePending();
            const isMtcError = line.includes('40') && window.toolsHandler?.mtcActive;
            if (isMtcError) {
                this.gcodeStreamer.waitingMTC = true;
                this.gcodeStreamer.paused = true;
                if (relatedEntry) {
                    this.gcodeStreamer.index = Math.max(0, relatedEntry.streamIndex);
                } else {
                    this.gcodeStreamer.index = Math.max(0, this.gcodeStreamer.index - 1);
                }
                window.term.writeln('\x1b[33m[MTC] Tool change pending - streaming paused, waiting for MTC to complete.\x1b[0m');
            } else {
                const error = relatedEntry
                    ? `${line} — G-code line ${relatedEntry.sourceLine}: ${relatedEntry.command}`
                    : line;
                this.abortGCodeStream(error);
                if (window.ws) {
                    window.ws.sendRealtime('\x18');
                }
            }
            return true;
        }

        return false;
    }

    resumeMTCStream() {
        if (!this.gcodeStreamer.active || !this.gcodeStreamer.waitingMTC) return;
        this.gcodeStreamer.waitingMTC = false;
        this.gcodeStreamer.paused = false;
        window.term.writeln('\x1b[32m[MTC] Resuming G-code stream.\x1b[0m');
        this.advanceGCodeStream();
    }
}

window.jobController = new JobController();

window.runCurrentJob = () => window.jobController.runCurrentJob();
window.pauseJob = () => window.jobController.pauseJob();
window.stopJob = () => window.jobController.stopJob();
