import { pathToFileUrl } from './model.js';
import { filmstripTimes } from './editing.js';

const FRAME_COUNT = 5;
const CELL_W = 96;
const CELL_H = 54;

export function waitForMedia(el, event, setup) {
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      el.removeEventListener(event, ready);
      el.removeEventListener('error', failed);
      if (error) reject(error); else resolve();
    };
    const ready = () => finish();
    const failed = () => finish(new Error('Could not decode the preview.'));
    const timer = setTimeout(failed, 6000);
    el.addEventListener(event, ready);
    el.addEventListener('error', failed);
    try { setup(); } catch (error) { finish(error); }
  });
}

function coverFrame(ctx, video, x) {
  const width = video.videoWidth;
  const height = video.videoHeight;
  const scale = Math.max(CELL_W / width, CELL_H / height);
  const w = CELL_W / scale;
  const h = CELL_H / scale;
  ctx.drawImage(video, (width - w) / 2, (height - h) / 2, w, h, x, 0, CELL_W, CELL_H);
}

export function createFilmstrips(onReady) {
  const cache = new Map();
  const queue = [];
  let working = 0;

  async function draw(job) {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    try {
      await waitForMedia(video, 'loadeddata', () => { video.src = pathToFileUrl(job.path); });
      const canvas = document.createElement('canvas');
      canvas.width = CELL_W * FRAME_COUNT;
      canvas.height = CELL_H;
      const ctx = canvas.getContext('2d');
      for (const [i, t] of job.times.entries()) {
        const time = Math.min(t, Math.max(0, video.duration - 0.001));
        if (Math.abs(video.currentTime - time) > 0.0005) {
          await waitForMedia(video, 'seeked', () => { video.currentTime = time; });
        }
        coverFrame(ctx, video, i * CELL_W);
      }
      job.url = canvas.toDataURL('image/jpeg', 0.74);
      if (cache.get(job.clipId) === job) onReady();
    } catch { /* A source the preview cannot decode keeps its bin thumbnail. */ }
    finally {
      video.removeAttribute('src');
      video.load();
    }
  }

  function pump() {
    while (working < 2 && queue.length) {
      const job = queue.shift();
      if (cache.get(job.clipId) !== job) continue;
      working += 1;
      draw(job).finally(() => { working -= 1; pump(); });
    }
  }

  return {
    prune(project) {
      const ids = new Set(project.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
      for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    },
    get(clip, media) {
      if (!media?.hasVideo || media.hasImage || media._missing) return media?._thumb;
      const times = filmstripTimes(clip, media, FRAME_COUNT);
      const key = JSON.stringify([media.path, ...times.map((time) => time.toFixed(3))]);
      let job = cache.get(clip.id);
      if (job?.key !== key) {
        job = { key, clipId: clip.id, path: media.path, times };
        cache.set(clip.id, job);
        queue.push(job);
        pump();
      }
      return job.url || media._thumb;
    },
  };
}
