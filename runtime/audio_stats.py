#!/usr/bin/env python3
"""Deterministic signal-level audio measurements (not a semantic or medical assessment)."""
import sys, os, json, wave, math
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.stderr.reconfigure(encoding='utf-8', errors='replace')
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(root, 'runtime', 'pylibs'))
import numpy as np

def db(v):
    return float(20.0 * math.log10(max(float(v), 1e-9)))

wav_path, out_path = sys.argv[1:3]
with wave.open(wav_path, 'rb') as wf:
    sr = wf.getframerate(); nch = wf.getnchannels(); sw = wf.getsampwidth(); frames = wf.getnframes()
    raw = wf.readframes(frames)
assert nch == 1 and sw == 2, 'expected mono 16-bit extracted audio'
x = np.frombuffer(raw, dtype='<i2').astype(np.float32) / 32768.0
n = len(x)
if n == 0:
    raise SystemExit('empty audio')
duration = n / float(sr)
peak = float(np.max(np.abs(x)))
rms = float(np.sqrt(np.mean(x * x + 1e-20)))
clipped = int(np.count_nonzero(np.abs(x) >= 0.999))
frame_len = int(sr * 0.02)
nframes = n // frame_len
fr = x[:nframes * frame_len].reshape(nframes, frame_len)
frame_rms = np.sqrt(np.mean(fr * fr, axis=1) + 1e-20)
frame_db = 20.0 * np.log10(np.maximum(frame_rms, 1e-9))
nonquiet = frame_db[frame_db > -70.0]
p10, p50, p95 = [float(np.percentile(nonquiet, q)) for q in (10, 50, 95)] if len(nonquiet) else [None, None, None]
threshold_db = -45.0
silent = frame_db < threshold_db
# Runs of silent 20 ms frames.
runs = []
i = 0
while i < nframes:
    if silent[i]:
        j = i + 1
        while j < nframes and silent[j]:
            j += 1
        runs.append((i, j))
        i = j
    else:
        i += 1
pauses = [(a, b) for a, b in runs if (b - a) * 0.02 >= 0.25]
longest = max([(b - a) * 0.02 for a, b in runs], default=0.0)
# Sampled spectral centroid and zero-crossing rate: descriptive only.
fft_len = 1024
step = max(1, (n - fft_len) // 800) if n > fft_len else 1
window = np.hanning(fft_len)
freqs = np.fft.rfftfreq(fft_len, 1.0 / sr)
centroids = []
for start in range(0, max(0, n - fft_len + 1), step):
    spec = np.abs(np.fft.rfft(x[start:start + fft_len] * window))
    energy = float(np.sum(spec * spec))
    if energy > 1e-8:
        centroids.append(float(np.sum(freqs * spec) / max(float(np.sum(spec)), 1e-12)))
zcr = float(np.mean(np.abs(np.diff(np.signbit(x).astype(np.int8)))))
out = {
    'sample_rate_hz': sr, 'duration_seconds': round(duration, 3),
    'overall_rms_dbfs': round(db(rms), 2), 'peak_dbfs': round(db(peak), 2),
    'clipped_samples': clipped, 'clipped_ratio': round(clipped / float(n), 8),
    'frame_ms': 20, 'active_frame_rms_dbfs_p10': round(p10, 2) if p10 is not None else None,
    'active_frame_rms_dbfs_p50': round(p50, 2) if p50 is not None else None,
    'active_frame_rms_dbfs_p95': round(p95, 2) if p95 is not None else None,
    'active_dynamic_range_db': round(p95 - p10, 2) if p10 is not None else None,
    'silence_threshold_dbfs': threshold_db, 'silent_ratio': round(float(np.mean(silent)), 4), 'silent_seconds': round(float(np.sum(silent)) * 0.02, 2),
    'pause_count_ge_0_25s': len(pauses), 'longest_silent_gap_seconds': round(longest, 2),
    'spectral_centroid_hz_mean': round(float(np.mean(centroids)), 1) if centroids else None,
    'zero_crossing_rate': round(zcr, 4),
    'notes': 'RMS/dBFS from the decoded mono 16 kHz mix. Silent-gap threshold is absolute (-45 dBFS); background music can fill gaps. Spectral centroid and zero-crossing rate are descriptive signal features, not speaker, emotion or music identification.'
}
with open(out_path, 'w', encoding='utf-8') as f:
    json.dump(out, f, ensure_ascii=False, indent=2)
print(json.dumps({'duration_seconds': out['duration_seconds'], 'overall_rms_dbfs': out['overall_rms_dbfs'], 'peak_dbfs': out['peak_dbfs'], 'silent_ratio': out['silent_ratio']}, ensure_ascii=False))
