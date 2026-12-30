#!/usr/bin/env python3
"""Tracker accuracy and speed on the simulator clips, for the tracker engines the server can use. Runs on the Pi, next to the
deployed app. The clips show a simulated person, so this compares settings; it does not say how well a real person is tracked.

    cd ~/smartmirror/bench
    ../.venv/bin/python track_eval.py --engine mp   --model full --out mp_full.json
    ../.venv/bin/python track_eval.py --engine lite --model full --threads 2 --out lite_full.json

Same input path as the server: JPEG -> cv2 reduced decode (640x360) -> engine. Every frame, in order, timestamps from the clip.
Errors are pixels of the 1280x720 frame, for joints truth calls visible. Per clip and overall:
  detect      frames with a pose / frames
  groups      mean and p95 error per joint group (shoulders, elbows, wrists, hips, knees, ankles)
  err12       mean of the 12 main joints; swap: fraction of frames where swapping left and right fits truth clearly better
  jitter      mean frame-to-frame change of (tracker - truth) over the main joints, px (meaningful on idle_front)
  maskIoU     IoU of the sent mask (thresholded at 128) with the label render's person pixels, at label resolution
  ms          engine time per frame (mean, p95), decode time
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

import cv2
import numpy as np

sys.path.insert(0, os.path.expanduser('~/smartmirror/app/server'))

MAIN = [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]
SWAP = [12, 11, 14, 13, 16, 15, 24, 23, 26, 25, 28, 27]
GROUPS = {'shoulders': (11, 12), 'elbows': (13, 14), 'wrists': (15, 16), 'hips': (23, 24), 'knees': (25, 26), 'ankles': (27, 28)}
MODELS = os.path.expanduser('~/smartmirror/models')


class MpEngine:
    def __init__(self, model):
        import mediapipe as mp
        from mediapipe.tasks.python import BaseOptions, vision
        self.mp = mp
        opts = vision.PoseLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=os.path.join(MODELS, f'pose_landmarker_{model}.task')),
            running_mode=vision.RunningMode.VIDEO, num_poses=1, output_segmentation_masks=True)
        self.lm = vision.PoseLandmarker.create_from_options(opts)
        self.last = 0

    def process(self, bgr, t_ms):
        from tracker import pose_array, mask_size
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        ts = max(self.last + 1, int(t_ms))
        self.last = ts
        res = self.lm.detect_for_video(self.mp.Image(image_format=self.mp.ImageFormat.SRGB, data=rgb), ts)
        pose = pose_array(res)
        mask = None
        if pose is not None and res.segmentation_masks:
            view = np.squeeze(res.segmentation_masks[0].numpy_view())
            mw, mh = mask_size(rgb.shape[1], rgb.shape[0])
            mask = np.clip(cv2.resize(view, (mw, mh), interpolation=cv2.INTER_AREA) * 255.0 + 0.5, 0, 255).astype(np.uint8)
        return pose, mask

    def close(self):
        self.lm.close()


class LiteEngine:
    def __init__(self, model, threads, smooth):
        from pose_litert import LitePose
        self.p = LitePose(os.path.join(MODELS, f'pose_landmarker_{model}.task'), threads=threads, smoothing=smooth)

    def process(self, bgr, t_ms):
        r = self.p.process(bgr, t_ms)
        return (None, None) if r is None else (r.pose, r.mask)

    def close(self):
        pass


def eval_clip(clip_dir, make_engine, stride=1):
    meta = json.load(open(os.path.join(clip_dir, 'meta.json')))
    idx = np.fromfile(os.path.join(clip_dir, 'frames.idx'), dtype='<u4')
    T = np.array(json.load(open(os.path.join(clip_dir, 'truth.json')))['joints'], dtype=np.float32)
    N, W, H, fps = meta['frames'], meta['w'], meta['h'], meta.get('fps', 30)
    LW, LH = meta['labelW'], meta['labelH']
    labels = np.memmap(os.path.join(clip_dir, 'labels.bin'), dtype=np.uint8, mode='r')
    eng = make_engine()
    pred = np.full((N, 33, 2), np.nan, np.float32)
    ious, t_eng, t_dec = [], [], []
    with open(os.path.join(clip_dir, 'frames.mjpeg'), 'rb') as data:
        for i in range(0, N, stride):
            data.seek(int(idx[i]))
            jpg = data.read(int(idx[i + 1]) - int(idx[i]))
            t0 = time.perf_counter()
            bgr = cv2.imdecode(np.frombuffer(jpg, np.uint8), cv2.IMREAD_REDUCED_COLOR_2)
            t1 = time.perf_counter()
            pose, mask = eng.process(bgr, i * 1000.0 / fps + 1.0)
            t2 = time.perf_counter()
            t_dec.append((t1 - t0) * 1000)
            t_eng.append((t2 - t1) * 1000)
            if pose is not None:
                pred[i] = pose[:, :2]
            if mask is not None:
                lab = labels[i * LW * LH:(i + 1) * LW * LH].reshape(LH, LW) > 0
                m = cv2.resize(mask, (LW, LH), interpolation=cv2.INTER_LINEAR) >= 128
                union = np.logical_or(lab, m).sum()
                if union:
                    ious.append(float(np.logical_and(lab, m).sum() / union))
    eng.close()
    ran = np.arange(0, N, stride)
    det = ~np.isnan(pred[ran, 0, 0])
    use = ran[det]
    scale = np.array([W, H], np.float32)
    P = pred[use][:, MAIN] * scale
    Tm = T[use][:, MAIN, :2] * scale
    vis = T[use][:, MAIN, 3] > 0.5
    err = np.linalg.norm(P - Tm, axis=2)
    err_sw = np.linalg.norm(pred[use][:, SWAP] * scale - Tm, axis=2)
    e = np.where(vis, err, np.nan)
    es = np.where(vis, err_sw, np.nan)
    with np.errstate(all='ignore'):
        f_err = np.nanmean(e, axis=1)
        f_sw = np.nanmean(es, axis=1)
    swapped = f_sw < 0.7 * f_err
    rel = P - Tm
    consec = np.diff(use) == stride
    jit_all = np.linalg.norm(np.diff(rel, axis=0), axis=2)
    both_vis = vis[1:] & vis[:-1]
    jit = jit_all[consec][both_vis[consec]]
    out = {
        'clip': meta['name'], 'frames': int(ran.size), 'detect': float(det.mean()),
        'err12': float(np.nanmean(f_err)) if use.size else None,
        'err12_p95': float(np.nanpercentile(f_err, 95)) if use.size else None,
        'swap': float(swapped.mean()) if use.size else None,
        'jitter': float(jit.mean()) if jit.size else None,
        'maskIoU': float(np.mean(ious)) if ious else None,
        'ms': float(np.mean(t_eng)), 'ms_p95': float(np.percentile(t_eng, 95)), 'decodeMs': float(np.mean(t_dec)),
        'groups': {},
        '_err': e, '_jit': jit,
    }
    for g, (a, b) in GROUPS.items():
        cols = [MAIN.index(a), MAIN.index(b)]
        v = e[:, cols][~swapped].reshape(-1)
        v = v[~np.isnan(v)]
        out['groups'][g] = {'mean': float(v.mean()) if v.size else None, 'p95': float(np.percentile(v, 95)) if v.size else None, 'n': int(v.size)}
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--clips', default=os.path.expanduser('~/smartmirror/clips'))
    ap.add_argument('--engine', choices=['mp', 'lite'], default='lite')
    ap.add_argument('--model', default='full')
    ap.add_argument('--threads', type=int, default=2)
    ap.add_argument('--smooth', default='all', help='all, none, or a comma list of lm,world,aux,vis')
    ap.add_argument('--stride', type=int, default=1)
    ap.add_argument('--out', default=None)
    ap.add_argument('names', nargs='*')
    a = ap.parse_args()
    if a.engine == 'mp':
        make = lambda: MpEngine(a.model)
        label = f'mp-{a.model}'
    else:
        smooth = '' if a.smooth == 'none' else a.smooth
        make = lambda: LiteEngine(a.model, a.threads, smooth)
        label = f'lite-{a.model}-t{a.threads}-s[{a.smooth}]'
    names = a.names or sorted(d for d in os.listdir(a.clips) if os.path.isfile(os.path.join(a.clips, d, 'meta.json')))
    rows, all_err, all_jit = [], [], []
    for n in names:
        r = eval_clip(os.path.join(a.clips, n), make, a.stride)
        all_err.append(r.pop('_err'))
        all_jit.append(r.pop('_jit'))
        rows.append(r)
        g = r['groups']
        print(f"{label} {n:<14} det {100 * r['detect']:5.1f}% err12 {r['err12'] or 0:6.1f} p95 {r['err12_p95'] or 0:6.1f} swap {100 * (r['swap'] or 0):4.1f}% "
              f"jit {r['jitter'] or 0:5.2f} iou {r['maskIoU'] or 0:.3f} ms {r['ms']:5.1f}/{r['ms_p95']:5.1f} dec {r['decodeMs']:4.1f} | "
              + ' '.join(f"{k[:3]} {v['mean'] or 0:5.1f}/{v['p95'] or 0:5.1f}" for k, v in g.items()), flush=True)
    E = np.concatenate([x for x in all_err if x.size], axis=0)
    summary = {'label': label, 'clips': len(rows),
               'detect': float(np.mean([r['detect'] for r in rows])),
               'err12': float(np.mean([r['err12'] for r in rows if r['err12'] is not None])),
               'swap': float(np.mean([r['swap'] for r in rows if r['swap'] is not None])),
               'jitter_idle': next((r['jitter'] for r in rows if r['clip'] == 'idle_front'), None),
               'maskIoU': float(np.mean([r['maskIoU'] for r in rows if r['maskIoU'] is not None])) if any(r['maskIoU'] for r in rows) else None,
               'ms': float(np.mean([r['ms'] for r in rows])), 'ms_p95': float(np.mean([r['ms_p95'] for r in rows])),
               'groups': {}}
    for g, (a_, b_) in GROUPS.items():
        cols = [MAIN.index(a_), MAIN.index(b_)]
        v = E[:, cols].reshape(-1)
        v = v[~np.isnan(v)]
        summary['groups'][g] = {'mean': float(v.mean()), 'p95': float(np.percentile(v, 95))}
    print('SUMMARY', json.dumps(summary), flush=True)
    if a.out:
        json.dump({'summary': summary, 'clips': rows}, open(a.out, 'w'), indent=1)


if __name__ == '__main__':
    main()
