#!/usr/bin/env python3
"""Local speech transcription for the Douyin connector (faster-whisper / CPU)."""
import sys, os, json, time, wave, traceback

sys.stdout.reconfigure(encoding='utf-8', errors='replace')
sys.stderr.reconfigure(encoding='utf-8', errors='replace')

def main():
    model_name, audio_path, out_jsonl, meta_json = sys.argv[1:5]
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    runtime = os.path.join(root, 'runtime')
    os.environ.setdefault('HF_ENDPOINT', 'https://hf-mirror.com')
    sys.path.insert(0, os.path.join(runtime, 'pylibs'))
    import numpy as np
    from faster_whisper import WhisperModel
    t0 = time.time()
    with wave.open(audio_path, 'rb') as wf:
        assert wf.getframerate() == 16000 and wf.getnchannels() == 1 and wf.getsampwidth() == 2
        audio = np.frombuffer(wf.readframes(wf.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    print('loading model ' + model_name, flush=True)
    threads = int(os.environ.get('DOUYIN_WHISPER_THREADS', str(min(8, os.cpu_count() or 4))))
    model = WhisperModel(model_name, device='cpu', compute_type=os.environ.get('DOUYIN_WHISPER_COMPUTE', 'int8'), cpu_threads=threads, download_root=os.path.join(runtime, 'models'))
    print('model loaded in %.1fs; audio %.2fs' % (time.time() - t0, len(audio) / 16000.0), flush=True)
    prompt = os.environ.get('DOUYIN_WHISPER_PROMPT', '以下是普通话视频的口播，请用简体中文准确转写，保留英文术语、数字和节拍口令。')
    segments, info = model.transcribe(
        audio, language=os.environ.get('DOUYIN_WHISPER_LANGUAGE', 'zh'), task='transcribe',
        beam_size=int(os.environ.get('DOUYIN_WHISPER_BEAM', '5')), vad_filter=True,
        vad_parameters=dict(min_silence_duration_ms=300, speech_pad_ms=200),
        initial_prompt=prompt or None, condition_on_previous_text=False,
        word_timestamps=False, temperature=0.0,
        no_speech_threshold=0.6, log_prob_threshold=-1.0, compression_ratio_threshold=2.4,
    )
    count = 0
    with open(out_jsonl, 'w', encoding='utf-8') as f:
        for seg in segments:
            text = (seg.text or '').strip()
            if not text:
                continue
            d = {'index': count, 'start': round(float(seg.start), 2), 'end': round(float(seg.end), 2), 'text': text,
                 'avg_logprob': round(float(seg.avg_logprob), 3), 'no_speech_prob': round(float(seg.no_speech_prob), 3), 'compression_ratio': round(float(seg.compression_ratio), 3)}
            f.write(json.dumps(d, ensure_ascii=False) + '\n'); f.flush()
            count += 1
            if count % 10 == 0 or count == 1:
                print('transcribed %d segments, current %.1fs' % (count, seg.end), flush=True)
    info_out = {'model': model_name, 'language': info.language, 'language_probability': round(float(info.language_probability), 4), 'duration_seconds': round(float(info.duration), 2), 'segments': count, 'elapsed_seconds': round(time.time() - t0, 2), 'threads': threads}
    with open(meta_json, 'w', encoding='utf-8') as f:
        json.dump(info_out, f, ensure_ascii=False)
    print('done: %d segments in %.1fs' % (count, time.time() - t0), flush=True)

if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        traceback.print_exc()
        sys.exit(1)
