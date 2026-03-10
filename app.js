'use strict';

// =============================================================
// INFINITE VOICE RECORDER — Web App v2
// =============================================================
// 録音: MediaRecorder（バックグラウンドでも動作）
// エンコード: WebCodecs AudioEncoder + mp4-muxer → MP4/AAC
// フォールバック: WAV（WebCodecs非対応ブラウザ用）
// バックグラウンド: visibilitychange + Service Worker通知
// =============================================================

const FREE_MAX_MINUTES    = 5;
const PREMIUM_MAX_MINUTES = 30;
const MIN_MINUTES         = 1;
const CHUNK_INTERVAL_MS   = 1000;   // MediaRecorder チャンク間隔 (ms)
const CONSOLIDATE_EVERY   = 10000;  // チャンク統合間隔 (ms)
const MP4_MUXER_URL       = 'https://cdn.jsdelivr.net/npm/mp4-muxer@5/build/mp4-muxer.mjs';

// =============================================================
// ヘルパー: WAV Blob 生成
// =============================================================
function createWAVBlob(float32, sampleRate) {
    const int16 = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
        const s = Math.max(-1, Math.min(1, float32[i]));
        int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    const dataLen = int16.buffer.byteLength;
    const buf = new ArrayBuffer(44 + dataLen);
    const v   = new DataView(buf);
    const w4  = (off, str) => [...str].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
    w4(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true);
    w4(8, 'WAVE');
    w4(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);              // PCM
    v.setUint16(22, 1, true);              // mono
    v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true); // byte rate
    v.setUint16(32, 2, true);              // block align
    v.setUint16(34, 16, true);             // bits/sample
    w4(36, 'data'); v.setUint32(40, dataLen, true);
    new Int16Array(buf, 44).set(int16);
    return new Blob([buf], { type: 'audio/wav' });
}

// =============================================================
// ヘルパー: PCM Float32Array → 波形画像 (data URL)
// =============================================================
function generateWaveformDataURL(pcm, width = 800, height = 60, gain = 2) {
    const canvas = document.createElement('canvas');
    canvas.width  = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#12122a';
    ctx.fillRect(0, 0, width, height);

    const mid           = height / 2;
    const samplesPerCol = pcm.length / width;

    // 第1パス: 各列のピーク・RMS と、全体の最大ピークを計算
    const peaks = new Float32Array(width);
    const rmss  = new Float32Array(width);
    let globalMax = 0;

    for (let x = 0; x < width; x++) {
        const start = Math.floor(x * samplesPerCol);
        const end   = Math.min(Math.floor((x + 1) * samplesPerCol), pcm.length);
        let peak = 0, rmsSum = 0;
        for (let i = start; i < end; i++) {
            const v = Math.abs(pcm[i]);
            if (v > peak) peak = v;
            rmsSum += pcm[i] * pcm[i];
        }
        peaks[x] = peak;
        rmss[x]  = end > start ? Math.sqrt(rmsSum / (end - start)) : 0;
        if (peak > globalMax) globalMax = peak;
    }

    // 正規化: 最大ピークが高さの40%になるよう正規化し、さらに gain 倍
    const TARGET = 0.40;
    const scale  = (globalMax > 0.001 ? TARGET / globalMax : 1) * gain;

    // 第2パス: 描画
    for (let x = 0; x < width; x++) {
        const peakH = Math.max(1, Math.min(peaks[x] * scale, 1) * (height * 0.92));
        const rmsH  = Math.max(1, Math.min(rmss[x]  * scale, 1) * (height * 0.92));

        // ピーク（薄い青）
        ctx.fillStyle = 'rgba(33,150,243,0.22)';
        ctx.fillRect(x, mid - peakH / 2, 1, peakH);

        // RMS（濃い青）
        ctx.fillStyle = '#2196F3';
        ctx.fillRect(x, mid - rmsH / 2, 1, rmsH);
    }

    // 中心線
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fillRect(0, mid, width, 1);

    return canvas.toDataURL('image/png');
}

// =============================================================
// ヘルパー: Blob配列 → AudioBuffer (PCM) デコード
// =============================================================
async function decodeBlobsToPCM(blobs, mimeType) {
    const combined     = new Blob(blobs, { type: mimeType || 'audio/webm' });
    const arrayBuffer  = await combined.arrayBuffer();
    // AudioContext は録音停止中でも decodeAudioData は動作する
    const ctx          = new AudioContext({ sampleRate: 44100 });
    try {
        return await ctx.decodeAudioData(arrayBuffer);
    } finally {
        ctx.close();
    }
}

// =============================================================
// ヘルパー: Float32Array (PCM) → MP4 Blob (WebCodecs + mp4-muxer)
// =============================================================
async function encodePCMtoMP4(float32, sampleRate) {
    const AAC_CONFIG = {
        codec: 'mp4a.40.2',   // AAC-LC
        sampleRate,
        numberOfChannels: 1,
        bitrate: 128_000,
    };

    // WebCodecs サポートチェック
    if (typeof AudioEncoder === 'undefined') throw new Error('AudioEncoder not available');
    const { supported } = await AudioEncoder.isConfigSupported(AAC_CONFIG);
    if (!supported) throw new Error('AAC encoding not supported');

    // mp4-muxer を CDN から動的インポート
    const { Muxer, ArrayBufferTarget } = await import(MP4_MUXER_URL);

    const target = new ArrayBufferTarget();
    const muxer  = new Muxer({
        target,
        audio: { codec: 'aac', sampleRate, numberOfChannels: 1 },
        fastStart: 'in-memory',
    });

    await new Promise((resolve, reject) => {
        const encoder = new AudioEncoder({
            output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
            error:  reject,
        });
        encoder.configure(AAC_CONFIG);

        // PCMを4096サンプルずつ送る
        const FRAME = 4096;
        for (let offset = 0; offset < float32.length; offset += FRAME) {
            const end   = Math.min(offset + FRAME, float32.length);
            const frame = float32.subarray(offset, end);
            const ts    = Math.round((offset / sampleRate) * 1_000_000); // µs
            const ad    = new AudioData({
                format: 'f32',
                sampleRate,
                numberOfFrames: frame.length,
                numberOfChannels: 1,
                timestamp: ts,
                data: frame,
            });
            encoder.encode(ad);
            ad.close();
        }

        encoder.flush().then(resolve).catch(reject);
    });

    muxer.finalize();
    return new Blob([target.buffer], { type: 'audio/mp4' });
}

// =============================================================
// RingBuffer — MediaRecorder Blob チャンクの環状バッファ
// =============================================================
class RingBuffer {
    constructor(maxDurationSeconds) {
        this.maxDurationSeconds = maxDurationSeconds;
        // chunks[0] = コーデックヘッダーを含む最初のチャンク（常に保持）
        // chunks[1..N] = 録音データチャンク（古いものは削除）
        this.chunks  = []; // {blob: Blob, timestamp: number}
        this.mimeType = '';
    }

    addChunk(blob) {
        this.chunks.push({ blob, timestamp: Date.now() });
        this._trim();
    }

    _trim() {
        const cutoff = Date.now() - this.maxDurationSeconds * 1000;
        // chunks[0] は常に保持
        let removeUpTo = 1;
        while (removeUpTo < this.chunks.length && this.chunks[removeUpTo].timestamp < cutoff) {
            removeUpTo++;
        }
        if (removeUpTo > 1) this.chunks.splice(1, removeUpTo - 1);
    }

    // 小さなチャンクを定期的に統合して save 時の処理を高速化
    consolidate() {
        const KEEP_RECENT = 5; // 最新5チャンクは個別保持（精度のため）
        if (this.chunks.length <= KEEP_RECENT + 1) return;

        const boundary = this.chunks.length - KEEP_RECENT;
        const toMerge  = this.chunks.slice(1, boundary); // chunks[0] 以外
        if (toMerge.length < 3) return;

        const merged = new Blob(toMerge.map(c => c.blob), { type: this.mimeType });
        this.chunks.splice(1, toMerge.length, { blob: merged, timestamp: toMerge[0].timestamp });
    }

    setMaxDuration(seconds) {
        this.maxDurationSeconds = seconds;
        this._trim();
    }

    getCurrentDurationSeconds() {
        if (this.chunks.length < 2) return 0;
        return Math.min(
            Math.round((Date.now() - this.chunks[1].timestamp) / 1000),
            this.maxDurationSeconds
        );
    }

    /** 直近 durationSeconds 分の Blob 配列（ヘッダーチャンク付き） */
    getBlobsForDuration(durationSeconds) {
        if (this.chunks.length === 0) return [];
        const cutoff = Date.now() - durationSeconds * 1000;
        return this.chunks
            .filter((c, i) => i === 0 || c.timestamp >= cutoff)
            .map(c => c.blob);
    }

    /** fromTimestamp 以降の Blob 配列（スマートセーブ用） */
    getBlobsFrom(fromTimestamp) {
        if (this.chunks.length === 0) return [];
        return this.chunks
            .filter((c, i) => i === 0 || c.timestamp >= fromTimestamp)
            .map(c => c.blob);
    }

    get hasData() { return this.chunks.length >= 2; }
    clear() { this.chunks = []; }
}

// =============================================================
// AudioRecorder — MediaRecorder + AnalyserNode (可視化用)
// =============================================================
class AudioRecorder {
    constructor(ringBuffer) {
        this.ringBuffer    = ringBuffer;
        this.mediaRecorder = null;
        this.stream        = null;
        this.audioContext  = null;
        this.analyser      = null;
        this.mimeType      = '';
        this.fileExtension = 'm4a';
        this.isActive      = false;
        this.onChunkAdded  = null;
    }

    async start() {
        this.stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                channelCount:     1,
                sampleRate:       44100,
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl:  false,
            },
        });

        // 可視化用 AudioContext（録音には不使用）
        this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        // Chrome/iOS は getUserMedia 許可後でも suspended になることがある — 明示的に resume
        if (this.audioContext.state === 'suspended') {
            await this.audioContext.resume().catch(() => {});
        }
        this.analyser    = this.audioContext.createAnalyser();
        this.analyser.fftSize               = 2048;
        this.analyser.smoothingTimeConstant = 0.8;
        const src = this.audioContext.createMediaStreamSource(this.stream);
        src.connect(this.analyser);

        // iOS バックグラウンド対策: 極小ノイズを出力することで音声セッションを維持
        // → iOS は音声出力が続いている間は JS 実行を停止しない
        this._startKeepAlive();

        // MediaRecorder: バックグラウンドでも動作し続ける
        this.mimeType      = AudioRecorder._bestMimeType();
        this.ringBuffer.mimeType = this.mimeType;
        const options      = this.mimeType ? { mimeType: this.mimeType } : {};
        this.mediaRecorder = new MediaRecorder(this.stream, options);

        this.mediaRecorder.ondataavailable = (e) => {
            if (e.data?.size > 0) {
                this.ringBuffer.addChunk(e.data);
                if (this.onChunkAdded) this.onChunkAdded();
            }
        };
        this.mediaRecorder.onerror = (e) => console.error('MediaRecorder error:', e);
        this.mediaRecorder.start(CHUNK_INTERVAL_MS);
        this.isActive = true;
    }

    stop() {
        this._stopKeepAlive();
        if (this.mediaRecorder?.state !== 'inactive') this.mediaRecorder?.stop();
        this.stream?.getTracks().forEach(t => t.stop());
        this.audioContext?.close();
        this.isActive = false;
    }

    /** iOS バックグラウンド録音維持: ~-100dB ノイズを出力して音声セッションをキープ */
    _startKeepAlive() {
        if (!this.audioContext || this._keepAliveNode) return;
        try {
            const ctx    = this.audioContext;
            const buf    = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
            const data   = buf.getChannelData(0);
            for (let i = 0; i < data.length; i++) {
                data[i] = (Math.random() * 2 - 1) * 1e-5; // ~-100dB 不可聴ノイズ
            }
            const src  = ctx.createBufferSource();
            src.buffer = buf;
            src.loop   = true;
            src.connect(ctx.destination);
            src.start(0);
            this._keepAliveNode = src;
        } catch (_) {}
    }

    _stopKeepAlive() {
        try { this._keepAliveNode?.stop(); } catch (_) {}
        this._keepAliveNode = null;
    }

    /** 可視化用: analyser は描画ループから直接アクセス可 (this.recorder.analyser) */
    getFrequencyData() {
        if (!this.analyser || !this.isActive) return null;
        const data = new Uint8Array(this.analyser.frequencyBinCount);
        this.analyser.getByteFrequencyData(data);
        return data;
    }

    /** バックグラウンド時: iOS では AudioContext を停止すると keep-alive が死ぬため一時停止しない */
    suspendVisualizer()  { /* intentionally no-op: keep AudioContext alive for iOS background */ }
    resumeVisualizer()   { this.audioContext?.resume().catch(() => {}); }

    static _bestMimeType() {
        const candidates = [
            'audio/webm;codecs=opus',
            'audio/webm',
            'audio/ogg;codecs=opus',
            'audio/ogg',
            'audio/mp4',
        ];
        for (const t of candidates) {
            if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
        }
        return '';
    }
}

// =============================================================
// App — メインコントローラー
// =============================================================
class App {
    constructor() {
        this.bufferMinutes  = 5;
        this.isPremium      = false;
        this.waveformGain   = 2;
        this.lastSaveTime   = null;  // ms
        this.savedFiles     = [];
        this._isEncoding    = false;
        this._pendingItems  = new Map(); // id → DOM更新用

        this.ringBuffer = new RingBuffer(this.bufferMinutes * 60);
        this.recorder   = new AudioRecorder(this.ringBuffer);

        this._animFrameId      = null;
        this._statusTimerId    = null;
        this._consolidateTimer = null;
        this._bgNotifyTimer    = null;
        this._swReg            = null;

        this._loadSettings();
        this._initUI();
        this._registerSW();
        this._start();
    }

    // ----------------------------------------------------------
    // 設定 (localStorage)
    // ----------------------------------------------------------
    _loadSettings() {
        try {
            const raw = localStorage.getItem('ivr_settings');
            if (raw) {
                const s = JSON.parse(raw);
                this.bufferMinutes = Math.max(MIN_MINUTES, Math.min(PREMIUM_MAX_MINUTES, s.bufferMinutes || 5));
                this.isPremium     = !!s.isPremium;
                this.waveformGain  = Math.max(1, Math.min(100, s.waveformGain || 2));
            }
        } catch (_) {}
        if (!this.isPremium && this.bufferMinutes > FREE_MAX_MINUTES) {
            this.bufferMinutes = FREE_MAX_MINUTES;
        }
        this.ringBuffer.setMaxDuration(this.bufferMinutes * 60);
    }

    _saveSettings() {
        localStorage.setItem('ivr_settings', JSON.stringify({
            bufferMinutes: this.bufferMinutes,
            isPremium:     this.isPremium,
            waveformGain:  this.waveformGain,
        }));
    }

    // ----------------------------------------------------------
    // UI 初期化
    // ----------------------------------------------------------
    _initUI() {
        this._setupCanvas();
        window.addEventListener('resize', () => this._setupCanvas());

        // Settings
        document.getElementById('settings-btn').addEventListener('click',        () => this._openSettings());
        document.getElementById('settings-close-btn').addEventListener('click',  () => this._closeSettings());
        document.getElementById('settings-overlay').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) this._closeSettings();
        });

        // Buffer slider
        const slider = document.getElementById('buffer-slider');
        slider.value = this.bufferMinutes;
        slider.addEventListener('input', (e) => this._onSliderInput(+e.target.value));

        // Waveform gain slider
        const gainSlider = document.getElementById('waveform-gain-slider');
        gainSlider.value = this.waveformGain;
        gainSlider.addEventListener('input', (e) => {
            this.waveformGain = +e.target.value;
            document.getElementById('waveform-gain-badge').textContent = `${this.waveformGain}×`;
            this._saveSettings();
        });

        // Premium toggle
        const toggle = document.getElementById('premium-toggle');
        toggle.checked = this.isPremium;
        toggle.addEventListener('change', (e) => {
            this.isPremium = e.target.checked;
            this._updateSettingsUI();
            this._saveSettings();
        });

        // Save button
        document.getElementById('save-btn').addEventListener('click', () => this._save());

        // Retry button
        document.getElementById('retry-btn').addEventListener('click', () => this._start());

        // Upgrade dialog
        document.getElementById('upgrade-cancel').addEventListener('click', () => {
            document.getElementById('upgrade-dialog').classList.add('hidden');
            document.getElementById('buffer-slider').value = this.bufferMinutes;
        });
        document.getElementById('upgrade-confirm').addEventListener('click', () => {
            this.isPremium = true;
            document.getElementById('premium-toggle').checked = true;
            document.getElementById('upgrade-dialog').classList.add('hidden');
            this._updateSettingsUI();
            this._saveSettings();
            this._applyBufferMinutes(+document.getElementById('buffer-slider').value);
        });

        // visibilitychange — バックグラウンド対応
        document.addEventListener('visibilitychange', () => this._onVisibilityChange());

        // ユーザー操作で AudioContext が suspended なら resume（iOS/Chromeブラウザポリシー対応）
        const resumeOnInteraction = () => {
            const ctx = this.recorder?.audioContext;
            if (ctx?.state === 'suspended') {
                ctx.resume().then(() => {
                    // resume 成功後に keep-alive を起動（iOS バックグラウンド録音維持）
                    this.recorder._startKeepAlive();
                }).catch(() => {});
            }
        };
        document.addEventListener('pointerdown', resumeOnInteraction);
        document.addEventListener('touchstart',  resumeOnInteraction, { passive: true });
        document.addEventListener('keydown',     resumeOnInteraction);

        this._updateSettingsUI();
        this._renderFiles();
    }

    _setupCanvas() {
        const canvas  = document.getElementById('waveform-canvas');
        const dpr     = window.devicePixelRatio || 1;
        // CSS が指定したサイズを実際の px で読み取る（PC: 280px / mobile: 240px / small: 210px）
        const cssSize = parseFloat(getComputedStyle(canvas).width) || 240;
        canvas.width  = cssSize * dpr;
        canvas.height = cssSize * dpr;
    }

    _updateSettingsUI() {
        document.getElementById('buffer-badge').textContent = `${this.bufferMinutes}分`;
        document.getElementById('waveform-gain-badge').textContent = `${this.waveformGain}×`;
        document.getElementById('tier-note').innerHTML = this.isPremium
            ? '<span class="tier-icon">⭐</span><span>有料版: 最大30分まで</span>'
            : `<span class="tier-icon">🆓</span><span>無料版: 最大${FREE_MAX_MINUTES}分まで</span>`;
        document.getElementById('format-info').textContent = 'M4A';
    }

    // ----------------------------------------------------------
    // Slider
    // ----------------------------------------------------------
    _onSliderInput(minutes) {
        if (!this.isPremium && minutes > FREE_MAX_MINUTES) {
            document.getElementById('upgrade-dialog').classList.remove('hidden');
            return;
        }
        this._applyBufferMinutes(minutes);
    }

    _applyBufferMinutes(minutes) {
        this.bufferMinutes = minutes;
        document.getElementById('buffer-slider').value = minutes;
        this.ringBuffer.setMaxDuration(minutes * 60);
        this._updateSettingsUI();
        this._saveSettings();
    }

    // ----------------------------------------------------------
    // 録音開始
    // ----------------------------------------------------------
    async _start() {
        document.getElementById('error-card').classList.add('hidden');
        document.getElementById('status-text').textContent = 'マイクに接続中...';
        document.getElementById('status-text').classList.remove('active');
        document.getElementById('mic-center').classList.add('idle');

        try {
            await this.recorder.start();

            this.recorder.onChunkAdded = () => {
                if (this.ringBuffer.hasData) {
                    document.getElementById('save-btn').disabled = false;
                }
            };

            document.getElementById('mic-center').classList.remove('idle');
            document.getElementById('status-text').classList.add('active');

            this._startAnimation();
            this._startStatusLoop();
            this._startConsolidateTimer();

        } catch (err) {
            console.error('Start failed:', err);
            this._showError(err);
        }
    }

    _showError(err) {
        const msgs = {
            NotAllowedError:       'マイクへのアクセスが拒否されました。\nブラウザのアドレスバーからマイク権限を許可してください。',
            PermissionDeniedError: 'マイクへのアクセスが拒否されました。\nブラウザの設定から許可してください。',
            NotFoundError:         'マイクが見つかりません。デバイスの接続を確認してください。',
            NotSupportedError:     'このブラウザは録音に対応していません。\nChrome / Firefox / Edge / Safari をお試しください。',
        };
        document.getElementById('error-text').textContent =
            msgs[err.name] || `エラー: ${err.message}`;
        document.getElementById('error-card').classList.remove('hidden');
        document.getElementById('status-text').textContent = '録音できません';
        document.getElementById('mic-center').classList.add('idle');
    }

    // ----------------------------------------------------------
    // 保存 — スマートセーブ (Pattern B) + MP4エンコード
    // ----------------------------------------------------------
    async _save() {
        if (!this.ringBuffer.hasData || this._isEncoding) return;

        const now              = Date.now();
        const bufferDurationMs = this.bufferMinutes * 60 * 1000;

        // スマートセーブ: 前回保存から buffer 時間以内なら差分のみ
        let blobs;
        if (this.lastSaveTime !== null && (now - this.lastSaveTime) < bufferDurationMs) {
            blobs = this.ringBuffer.getBlobsFrom(this.lastSaveTime);
        } else {
            blobs = this.ringBuffer.getBlobsForDuration(this.bufferMinutes * 60);
        }

        if (blobs.length < 2) {
            this._toast('保存するデータがありません');
            return;
        }

        this.lastSaveTime = now;
        this._isEncoding  = true;
        this._setSaveButtonState('encoding');

        // プレースホルダーをリストに追加（即座にフィードバック）
        const pendingId = now;
        this._addPendingFile(pendingId, now);

        try {
            // Step1: Blob → PCM (decodeAudioData — ブラウザネイティブ、高速)
            const audioBuffer = await decodeBlobsToPCM(blobs, this.recorder.mimeType);
            const pcm         = audioBuffer.getChannelData(0); // Float32Array mono
            const sampleRate  = audioBuffer.sampleRate;
            const durationSec = Math.round(pcm.length / sampleRate);

            // Step2: PCM → MP4 (WebCodecs) or WAV (fallback)
            let resultBlob, ext;
            try {
                resultBlob = await encodePCMtoMP4(pcm, sampleRate);
                ext        = 'm4a';
            } catch (encErr) {
                console.warn('MP4 encoding failed, using WAV:', encErr);
                resultBlob = createWAVBlob(pcm, sampleRate);
                ext        = 'wav';
            }

            const ts       = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const filename    = `recording_${ts}.${ext}`;
            const url         = URL.createObjectURL(resultBlob);
            const waveformUrl = generateWaveformDataURL(pcm, 800, 60, this.waveformGain);

            this._finalizePendingFile(pendingId, { url, filename, durationSec, size: resultBlob.size, savedAt: now, waveformUrl });
            this._toast(`保存しました: ${filename}`);

        } catch (err) {
            console.error('Save failed:', err);
            this._removePendingFile(pendingId);
            this._toast('保存に失敗しました');
        } finally {
            this._isEncoding = false;
            this._setSaveButtonState('ready');
        }
    }

    _setSaveButtonState(state) {
        const btn = document.getElementById('save-btn');
        if (state === 'encoding') {
            btn.disabled    = true;
            btn.dataset.orig = btn.innerHTML;
            btn.innerHTML   = '<span class="spinner"></span>変換中...';
        } else {
            if (btn.dataset.orig) btn.innerHTML = btn.dataset.orig;
            btn.disabled = !this.ringBuffer.hasData;
        }
    }

    // ----------------------------------------------------------
    // ファイルリスト管理
    // ----------------------------------------------------------
    _addPendingFile(id, savedAt) {
        const entry = { id, savedAt, pending: true };
        this.savedFiles.unshift(entry);
        this._pendingItems.set(id, entry);
        this._renderFiles();
    }

    _finalizePendingFile(id, { url, filename, durationSec, size, savedAt, waveformUrl }) {
        const idx = this.savedFiles.findIndex(f => f.id === id);
        if (idx !== -1) {
            this.savedFiles[idx] = { id, url, filename, durationSec, size, savedAt, waveformUrl, pending: false };
        }
        this._pendingItems.delete(id);
        this._renderFiles();
    }

    _removePendingFile(id) {
        const idx = this.savedFiles.findIndex(f => f.id === id);
        if (idx !== -1) this.savedFiles.splice(idx, 1);
        this._pendingItems.delete(id);
        this._renderFiles();
    }

    _deleteFile(index) {
        const f = this.savedFiles[index];
        if (f?.url) URL.revokeObjectURL(f.url);
        this.savedFiles.splice(index, 1);
        this._renderFiles();
    }

    _renderFiles() {
        const list    = document.getElementById('files-list');
        const countEl = document.getElementById('file-count');
        countEl.textContent = `${this.savedFiles.length}件`;

        if (this.savedFiles.length === 0) {
            list.innerHTML = `
                <div class="empty-state">
                    <div class="empty-icon">📭</div>
                    <div class="empty-text">まだ保存されていません<br>「保存」ボタンで直近の音声を保存できます</div>
                </div>`;
            return;
        }

        list.innerHTML = this.savedFiles.map((f, i) => {
            if (f.pending) {
                const time = new Date(f.savedAt).toLocaleTimeString('ja-JP');
                return `
                <div class="file-item file-item--pending" data-index="${i}">
                    <div class="file-meta">
                        <span class="file-time">${time}</span>
                        <span class="file-duration-badge pending-badge">変換中...</span>
                    </div>
                    <div class="pending-bar"><div class="pending-bar-fill"></div></div>
                </div>`;
            }

            const d    = f.durationSec;
            const dur  = `${Math.floor(d / 60)}:${String(d % 60).padStart(2, '0')}`;
            const time = new Date(f.savedAt).toLocaleTimeString('ja-JP');
            const size = App._fmt(f.size);
            return `
            <div class="file-item" data-index="${i}">
                <div class="file-meta">
                    <span class="file-time">${time} · ${size}</span>
                    <span class="file-duration-badge">${dur}</span>
                </div>
                <div class="file-name">${f.filename}</div>
                ${f.waveformUrl
                    ? `<img src="${f.waveformUrl}" class="waveform-img" alt="waveform" title="録音波形">`
                    : ''}
                <audio controls src="${f.url}" class="audio-player" preload="none"></audio>
                <div class="file-actions">
                    <a href="${f.url}" download="${f.filename}" class="btn-download">⬇ ダウンロード</a>
                    <button class="btn-delete" data-index="${i}">🗑</button>
                </div>
            </div>`;
        }).join('');

        list.querySelectorAll('.btn-delete').forEach(btn => {
            btn.addEventListener('click', () => this._deleteFile(+btn.dataset.index));
        });
    }

    static _fmt(bytes) {
        if (bytes < 1024)      return bytes + ' B';
        if (bytes < 1048576)   return (bytes / 1024).toFixed(0) + ' KB';
        return (bytes / 1048576).toFixed(1) + ' MB';
    }

    // ----------------------------------------------------------
    // 波形アニメーション
    // ----------------------------------------------------------
    _startAnimation() {
        if (this._animFrameId) cancelAnimationFrame(this._animFrameId);
        const canvas = document.getElementById('waveform-canvas');
        const dpr    = window.devicePixelRatio || 1;

        // 時間領域データ用バッファ（波形ライン描画）
        let timeDomainBuf = null;

        const draw = () => {
            const ctx = canvas.getContext('2d');
            const W   = canvas.width  / dpr;   // CSS px 幅
            const H   = canvas.height / dpr;   // CSS px 高さ
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.save();
            ctx.scale(dpr, dpr);

            const cx = W / 2;
            const cy = H / 2;

            const analyser = this.recorder.analyser;

            // AudioContext が suspended または analyser 未設定 → アイドル表示
            if (!analyser || this.recorder.audioContext?.state === 'suspended') {
                this._drawIdle(ctx, cx, cy);
                ctx.restore();
                this._animFrameId = requestAnimationFrame(draw);
                return;
            }

            // ---- 周波数データ (放射状バー) ----
            const freqLen  = analyser.frequencyBinCount;
            const freqData = new Uint8Array(freqLen);
            analyser.getByteFrequencyData(freqData);

            const BARS     = 64;
            const R_INNER  = 56;
            const R_MAX    = 96;          // バーの最大外径
            const useBins  = Math.floor(freqLen * 0.65);

            for (let i = 0; i < BARS; i++) {
                const angle  = (i / BARS) * Math.PI * 2 - Math.PI / 2;
                const binIdx = Math.floor((i / BARS) * useBins);
                const amp    = freqData[binIdx] / 255;
                const r      = R_INNER + amp * (R_MAX - R_INNER);

                const x1 = cx + Math.cos(angle) * R_INNER;
                const y1 = cy + Math.sin(angle) * R_INNER;
                const x2 = cx + Math.cos(angle) * r;
                const y2 = cy + Math.sin(angle) * r;

                const alpha = 0.25 + amp * 0.75;
                ctx.beginPath();
                ctx.moveTo(x1, y1);
                ctx.lineTo(x2, y2);
                ctx.strokeStyle = `rgba(33,150,243,${alpha})`;
                ctx.lineWidth   = 2.8;
                ctx.lineCap     = 'round';
                ctx.stroke();
            }

            // 内側リング
            ctx.beginPath();
            ctx.arc(cx, cy, R_INNER - 1, 0, Math.PI * 2);
            ctx.strokeStyle = 'rgba(33,150,243,0.18)';
            ctx.lineWidth   = 1.5;
            ctx.stroke();

            // ---- 時間領域波形ライン（内側円の中）----
            const tdLen = analyser.fftSize;
            if (!timeDomainBuf || timeDomainBuf.length !== tdLen) {
                timeDomainBuf = new Uint8Array(tdLen);
            }
            analyser.getByteTimeDomainData(timeDomainBuf);

            const lineW   = (R_INNER - 8) * 2;  // 描画幅
            const lineX0  = cx - lineW / 2;
            const SAMPLES = Math.min(tdLen, 256); // 表示サンプル数

            ctx.beginPath();
            for (let i = 0; i < SAMPLES; i++) {
                const x   = lineX0 + (i / (SAMPLES - 1)) * lineW;
                const amp = (timeDomainBuf[Math.floor((i / SAMPLES) * tdLen)] / 128) - 1;
                const y   = cy + amp * (R_INNER - 10);
                i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
            }
            ctx.strokeStyle = 'rgba(21,101,192,0.80)';
            ctx.lineWidth   = 1.5;
            ctx.lineJoin    = 'round';
            ctx.stroke();

            ctx.restore();
            this._animFrameId = requestAnimationFrame(draw);
        };
        draw();
    }

    _drawIdle(ctx, cx, cy) {
        // アイドル時: ライトテーマに合わせたグレーリング
        ctx.beginPath();
        ctx.arc(cx, cy, 56, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(0,0,0,0.12)';
        ctx.lineWidth   = 1.5;
        ctx.stroke();
    }

    _stopAnimation() {
        if (this._animFrameId) cancelAnimationFrame(this._animFrameId);
        this._animFrameId = null;
    }

    // ----------------------------------------------------------
    // ステータスループ
    // ----------------------------------------------------------
    _startStatusLoop() {
        if (this._statusTimerId) clearInterval(this._statusTimerId);
        this._statusTimerId = setInterval(() => {
            const secs     = this.ringBuffer.getCurrentDurationSeconds();
            const statusEl = document.getElementById('status-text');
            const durEl    = document.getElementById('buffer-duration');

            // AudioContext が suspended のままなら波形を有効化するよう促す
            if (this.recorder.isActive && this.recorder.audioContext?.state === 'suspended') {
                statusEl.textContent = '画面をタップして波形を表示';
                statusEl.classList.remove('active');
                durEl.textContent = '';
                return;
            }

            if (secs > 0) {
                statusEl.textContent = 'バッファリング中';
                statusEl.classList.add('active');
                durEl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
            } else {
                statusEl.textContent = '録音待機中';
                durEl.textContent    = '';
            }
        }, 500);
    }

    // ----------------------------------------------------------
    // チャンク統合タイマー（download 高速化）
    // ----------------------------------------------------------
    _startConsolidateTimer() {
        if (this._consolidateTimer) clearInterval(this._consolidateTimer);
        this._consolidateTimer = setInterval(() => {
            this.ringBuffer.consolidate();
        }, CONSOLIDATE_EVERY);
    }

    // ----------------------------------------------------------
    // バックグラウンド対応 — visibilitychange
    // ----------------------------------------------------------
    _onVisibilityChange() {
        if (document.hidden) {
            // タブが隠れた → 可視化停止（録音は MediaRecorder が継続）
            this._stopAnimation();
            this.recorder.suspendVisualizer();
            // 通知を表示
            this._startBgNotify();
        } else {
            // タブが見えた → 可視化再開
            clearInterval(this._bgNotifyTimer);
            this._bgNotifyTimer = null;
            this.recorder.resumeVisualizer();
            this._startAnimation();
            // 通知を消す
            this._sendToSW({ type: 'DISMISS_NOTIFICATION' });
        }
    }

    _startBgNotify() {
        if (Notification.permission !== 'granted') {
            Notification.requestPermission().then(perm => {
                if (perm === 'granted') this._startBgNotify();
            });
            return;
        }
        // 即座に通知
        this._sendBgNotification('SHOW_NOTIFICATION');
        // 30秒ごとに更新
        clearInterval(this._bgNotifyTimer);
        this._bgNotifyTimer = setInterval(() => {
            this._sendBgNotification('UPDATE_NOTIFICATION');
        }, 30_000);
    }

    _sendBgNotification(type) {
        const secs = this.ringBuffer.getCurrentDurationSeconds();
        this._sendToSW({ type, mins: Math.floor(secs / 60), secs: secs % 60 });
    }

    // ----------------------------------------------------------
    // Service Worker
    // ----------------------------------------------------------
    async _registerSW() {
        if (!('serviceWorker' in navigator)) return;
        try {
            this._swReg = await navigator.serviceWorker.register('./sw.js');
            navigator.serviceWorker.addEventListener('message', (e) => {
                if (e.data?.type === 'SAVE_FROM_BG') this._save();
            });
        } catch (e) {
            console.warn('SW registration failed:', e);
        }
    }

    async _sendToSW(msg) {
        try {
            const reg = await navigator.serviceWorker.ready;
            reg.active?.postMessage(msg);
        } catch (_) {}
    }

    // ----------------------------------------------------------
    // Settings パネル
    // ----------------------------------------------------------
    _openSettings() {
        document.getElementById('settings-overlay').classList.remove('hidden');
        requestAnimationFrame(() =>
            document.getElementById('settings-sheet').classList.add('open')
        );
    }

    _closeSettings() {
        document.getElementById('settings-sheet').classList.remove('open');
        setTimeout(() => document.getElementById('settings-overlay').classList.add('hidden'), 320);
    }

    // ----------------------------------------------------------
    // Toast
    // ----------------------------------------------------------
    _toast(msg) {
        document.querySelector('.toast')?.remove();
        const el = document.createElement('div');
        el.className   = 'toast';
        el.textContent = msg;
        document.body.appendChild(el);
        requestAnimationFrame(() => {
            el.classList.add('visible');
            setTimeout(() => {
                el.classList.remove('visible');
                setTimeout(() => el.remove(), 300);
            }, 3500);
        });
    }
}

// =============================================================
// 起動
// =============================================================
window.addEventListener('DOMContentLoaded', () => {
    if (!navigator.mediaDevices?.getUserMedia) {
        document.getElementById('status-text').textContent = '非対応ブラウザ';
        document.getElementById('error-text').textContent =
            'このブラウザは録音に対応していません。\nChrome / Firefox / Edge / Safari 14.1以降をお試しください。';
        document.getElementById('error-card').classList.remove('hidden');
        document.getElementById('retry-btn').style.display = 'none';
        return;
    }
    window._app = new App();
});
