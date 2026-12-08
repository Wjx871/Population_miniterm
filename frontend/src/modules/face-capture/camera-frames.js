/** @typedef {{source: CanvasImageSource, mediaTimeMs:number, timestampMs:number, mediaFrameNumber?:number, mirrored?:false}} FrameCandidate */
/** @typedef {{frameId:number, epoch:number, mediaTimeMs:number, timestampMs:number, width:number, height:number, source:ImageBitmap, mirrored:false}} FrozenFrame */
/** @typedef {{start:(onFrame:(frame:FrameCandidate)=>void, onDiscontinuity?:(reason:string)=>void)=>void|Promise<void>, stop:()=>void}} FrameSource */

/** Manual source for synthetic canvases and tests; this does not access media devices. */
export function createSyntheticFrameSource() {
  let emit;
  let signal;
  return {
    start(onFrame, onDiscontinuity) {
      emit = onFrame;
      signal = onDiscontinuity;
    },
    push(frame) { emit?.(frame); },
    discontinuity(reason) { signal?.(reason); },
    stop() { emit = signal = undefined; },
  };
}

/**
 * Observe decoded video frames. Prefer rVFC; RAF uses media time, not pixel similarity, for deduplication.
 * The video element remains an untransformed source even if CSS mirrors its on-screen preview.
 */
export function createVideoFrameSource(video, {
  requestFrame = callback => requestAnimationFrame(callback),
  cancelFrame = id => cancelAnimationFrame(id),
  visibilityDocument = globalThis.document,
  orientationTarget = globalThis.screen?.orientation ?? globalThis.window,
} = {}) {
  const videoCallbacks = typeof video.requestVideoFrameCallback === 'function' && typeof video.cancelVideoFrameCallback === 'function';
  const orientationEvent = orientationTarget === globalThis.window ? 'orientationchange' : 'change';
  let stopCurrent;

  return {
    start(onFrame, onDiscontinuity = () => {}) {
      stopCurrent?.();
      let running = true;
      let scheduled;
      let previousTime;
      let width = video.videoWidth;
      let height = video.videoHeight;
      const arm = () => {
        if (running) scheduled = videoCallbacks ? video.requestVideoFrameCallback(frame) : requestFrame(frame);
      };
      const dimensionsChanged = () => {
        const nextWidth = video.videoWidth;
        const nextHeight = video.videoHeight;
        const changed = width > 0 && height > 0 && nextWidth > 0 && nextHeight > 0 && (width !== nextWidth || height !== nextHeight);
        width = nextWidth;
        height = nextHeight;
        if (changed) onDiscontinuity('DIMENSIONS_CHANGED');
        return changed;
      };
      function frame(timestampMs, metadata) {
        scheduled = undefined;
        if (!running) return;
        try {
          if (visibilityDocument?.hidden || dimensionsChanged() || !width || !height || video.readyState < 2) return;
          const mediaTimeMs = 1000 * (metadata?.mediaTime ?? video.currentTime);
          if (!Number.isFinite(mediaTimeMs) || mediaTimeMs === previousTime) return;
          if (previousTime !== undefined && mediaTimeMs < previousTime) {
            previousTime = mediaTimeMs;
            onDiscontinuity('MEDIA_TIME_RESET');
            return;
          }
          previousTime = mediaTimeMs;
          onFrame({ source: video, timestampMs, mediaTimeMs, mediaFrameNumber: metadata?.presentedFrames, mirrored: false });
        } finally {
          arm();
        }
      }
      function visibility() { if (visibilityDocument.hidden) onDiscontinuity('PAGE_HIDDEN'); }
      const rotate = () => onDiscontinuity('DEVICE_ROTATED');
      const ended = () => onDiscontinuity('STREAM_ENDED');
      const interrupted = () => onDiscontinuity('STREAM_INTERRUPTED');
      video.addEventListener('resize', dimensionsChanged);
      video.addEventListener('ended', ended);
      video.addEventListener('emptied', interrupted);
      visibilityDocument?.addEventListener('visibilitychange', visibility);
      orientationTarget?.addEventListener(orientationEvent, rotate);
      stopCurrent = () => {
        running = false;
        if (scheduled !== undefined) {
          if (videoCallbacks) video.cancelVideoFrameCallback(scheduled);
          else cancelFrame(scheduled);
        }
        video.removeEventListener('resize', dimensionsChanged);
        video.removeEventListener('ended', ended);
        video.removeEventListener('emptied', interrupted);
        visibilityDocument?.removeEventListener('visibilitychange', visibility);
        orientationTarget?.removeEventListener(orientationEvent, rotate);
      };
      arm();
    },
    stop() { stopCurrent?.(); stopCurrent = undefined; },
  };
}

/**
 * Deferred product integration point. Creating this source does not request camera permission.
 * Invoke start only after an explicit user action; use stop to immediately close every track.
 */
export function createCameraFrameSource(constraints, {
  getUserMedia = value => navigator.mediaDevices.getUserMedia(value),
  video: previewVideo,
  visibilityDocument = globalThis.document,
  ...videoOptions
} = {}) {
  let video = previewVideo;
  let stream;
  let delegate;
  let cleanEvents;
  let generation = 0;

  function stop() {
    generation++;
    delegate?.stop();
    delegate = undefined;
    cleanEvents?.();
    cleanEvents = undefined;
    for (const track of stream?.getTracks() ?? []) track.stop();
    stream = undefined;
    if (video) video.srcObject = null;
    if (!previewVideo) video = undefined;
  }

  return {
    get video() { return video; },
    async start(onFrame, onDiscontinuity = () => {}) {
      stop();
      const current = generation;
      const active = () => current === generation;
      const invalidate = reason => {
        if (!active()) return;
        if (['PAGE_HIDDEN', 'STREAM_ENDED', 'STREAM_INTERRUPTED'].includes(reason)) stop();
        onDiscontinuity(reason);
      };
      try {
        if (visibilityDocument?.hidden) { invalidate('PAGE_HIDDEN'); return; }
        const newStream = await getUserMedia({ video: constraints ?? true, audio: false });
        if (!active() || visibilityDocument?.hidden) {
          for (const track of newStream.getTracks()) track.stop();
          if (active()) invalidate('PAGE_HIDDEN');
          return;
        }
        stream = newStream;
        const tracks = stream.getVideoTracks();
        if (tracks.length === 0 || tracks.some(track => track.readyState === 'ended')) { invalidate('STREAM_ENDED'); return; }
        video ??= document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        const ended = () => invalidate('STREAM_ENDED');
        const interrupted = () => invalidate('STREAM_INTERRUPTED');
        const onHidden = () => { if (visibilityDocument.hidden) invalidate('PAGE_HIDDEN'); };
        tracks.forEach(track => {
          track.addEventListener('ended', ended);
          track.addEventListener('mute', interrupted);
        });
        stream.addEventListener('inactive', ended);
        const watchedStream = stream;
        // Also watch while video.play() is pending, before the video delegate starts.
        visibilityDocument?.addEventListener('visibilitychange', onHidden);
        cleanEvents = () => {
          tracks.forEach(track => {
            track.removeEventListener('ended', ended);
            track.removeEventListener('mute', interrupted);
          });
          watchedStream.removeEventListener('inactive', ended);
          visibilityDocument?.removeEventListener('visibilitychange', onHidden);
        };
        await video.play();
        if (!active()) return;
        delegate = createVideoFrameSource(video, { visibilityDocument, ...videoOptions });
        delegate.start(onFrame, invalidate);
      } catch (error) {
        if (!active()) return;
        stop();
        throw error;
      }
    },
    stop,
  };
}

/**
 * Own a single frozen candidate through analysis and (if selected) encoding. `onResult` may return
 * a promise that keeps that candidate alive while it encodes. Consumers must not retain the bitmap.
 * @param {{frameSource:FrameSource, getEpoch:()=>number,
 * analyze:(frame:FrozenFrame)=>Promise<{frameId:number, epoch:number}>|{frameId:number, epoch:number},
 * onResult:(result:object, frame:FrozenFrame)=>void|Promise<void>, onError?:(err:Error)=>void,
 * onDiscontinuity?:(reason:string)=>void, freezeFrame?:(source:CanvasImageSource)=>Promise<ImageBitmap>|ImageBitmap,
 * allocateFrameId?:()=>number, minIntervalMs?:number, now?:()=>number}} options
 */
export function createFrameScheduler({ frameSource, getEpoch, analyze, onResult, onError = () => {}, onDiscontinuity = () => {},
  freezeFrame = source => createImageBitmap(source), allocateFrameId, minIntervalMs = 0, now = () => performance.now() }) {
  let running = false;
  let session = 0;
  let nextId = 0;
  let job;
  let lastEpoch;
  let mediaTime;
  let mediaFrame;
  let acceptedAt;

  function resetSourcePosition() { mediaTime = mediaFrame = acceptedAt = undefined; }

  function discardJob() {
    if (!job) return;
    job.stale = true;
    job.image?.close?.();
    job.image = undefined;
  }

  function receive(candidate) {
    if (!running || candidate?.mirrored === true || !candidate?.source) return;
    const epoch = getEpoch();
    if (epoch !== lastEpoch) { resetSourcePosition(); lastEpoch = epoch; }
    const timestampMs = candidate.timestampMs ?? now();
    const time = candidate.mediaTimeMs;
    const number = candidate.mediaFrameNumber;
    if (!Number.isFinite(time) || time < 0 || !Number.isFinite(timestampMs) || (mediaTime !== undefined && time <= mediaTime)
      || (number !== undefined && mediaFrame !== undefined && number <= mediaFrame)) return;
    // Mark seen even under load: a busy frame is dropped, never retried or queued from a later RAF.
    mediaTime = time;
    mediaFrame = number;
    if (job || (acceptedAt !== undefined && timestampMs - acceptedAt < minIntervalMs)) return;
    acceptedAt = timestampMs;
    const frameId = allocateFrameId ? allocateFrameId() : nextId + 1;
    if (!Number.isSafeInteger(frameId) || frameId <= nextId) { onError(new Error('INVALID_FRAME_ID')); return; }
    nextId = frameId;
    const work = { session, stale: false, image: undefined };
    job = work;
    const isCurrent = () => running && session === work.session && getEpoch() === epoch && !work.stale;

    void (async () => {
      try {
        // Snapshot immediately, before yielding; the source element/canvas can advance while we await it.
        work.image = await freezeFrame(candidate.source);
        if (!isCurrent()) return;
        if (!work.image || !work.image.width || !work.image.height) throw new Error('FRAME_FREEZE_FAILED');
        const frozen = Object.freeze({ frameId, epoch, mediaTimeMs: time, timestampMs,
          width: work.image.width, height: work.image.height, source: work.image, mirrored: false });
        const result = await analyze(frozen);
        if (!isCurrent() || result?.frameId !== frameId || result?.epoch !== epoch) return;
        await onResult(result, frozen);
      } catch (error) {
        if (isCurrent()) onError(error);
      } finally {
        work.image?.close?.();
        work.image = undefined;
        job = undefined;
      }
    })();
  }

  function stop() {
    if (!running) return;
    running = false;
    session++;
    discardJob();
    frameSource.stop();
  }

  return {
    start() {
      if (running) return;
      running = true;
      const startedSession = ++session;
      resetSourcePosition();
      const discontinuity = reason => {
        if (!running || session !== startedSession) return;
        discardJob();
        resetSourcePosition();
        onDiscontinuity(reason);
      };
      try {
        const startup = frameSource.start(frame => { if (session === startedSession) receive(frame); }, discontinuity);
        return startup?.catch(error => { if (session === startedSession) { stop(); throw error; } });
      } catch (error) {
        stop();
        throw error;
      }
    },
    get busy() { return Boolean(job); },
    stop,
  };
}
