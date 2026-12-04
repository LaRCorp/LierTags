import { useCallback, useEffect, useRef, useState } from 'react';

const VOLUME_STORAGE_KEY = 'liertags_player_volume';
const AUDIO_SERVER_BASE = 'http://127.0.0.1:8766/api/audio';

export interface AudioClockSource {
  filePath: string | null;
  isPlaying: boolean;
  isLoading: boolean;
  currentTimeMs: number;
  durationMs: number;
  volume: number;
  playbackRate: number;
  error: string | null;
  getAccurateTimeMs: () => number;
  play: () => Promise<void>;
  pause: () => void;
  togglePlay: () => Promise<void>;
  seekToMs: (ms: number) => void;
  seekRelativeMs: (deltaMs: number) => void;
  setVolume: (vol: number) => void;
  setPlaybackRate: (rate: number) => void;
  stopAndUnload: () => void;
}

export function buildAudioStreamUrl(filePath: string): string {
  return `${AUDIO_SERVER_BASE}?path=${encodeURIComponent(filePath)}`;
}

export function useAudioPlayer(filePath: string | null, fallbackDurationSec = 0): AudioClockSource {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const loadedPathRef = useRef<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [durationMs, setDurationMs] = useState(fallbackDurationSec * 1000);
  const [playbackRate, setPlaybackRateState] = useState(1);
  const [error, setError] = useState<string | null>(null);
  const [volume, setVolumeState] = useState<number>(() => {
    const saved = localStorage.getItem(VOLUME_STORAGE_KEY);
    const parsed = saved ? Number.parseFloat(saved) : 0.85;
    return Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0.85;
  });

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const ensureAudioElement = useCallback((): HTMLAudioElement => {
    if (!audioRef.current) {
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.volume = volume;
      audio.playbackRate = playbackRate;
      audioRef.current = audio;
    }
    return audioRef.current;
  }, [playbackRate, volume]);

  // Reset state when active track filePath changes
  useEffect(() => {
    const audio = audioRef.current;
    stopRaf();
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    loadedPathRef.current = null;
    setIsPlaying(false);
    setIsLoading(false);
    setCurrentTimeMs(0);
    setDurationMs(fallbackDurationSec * 1000);
    setError(null);
  }, [filePath, fallbackDurationSec, stopRaf]);

  // Attach audio events
  useEffect(() => {
    const audio = ensureAudioElement();

    const onLoadedMetadata = () => {
      setIsLoading(false);
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDurationMs(audio.duration * 1000);
      }
    };
    const onPlay = () => {
      setIsPlaying(true);
      setIsLoading(false);
    };
    const onPause = () => {
      setIsPlaying(false);
      setCurrentTimeMs(audio.currentTime * 1000);
    };
    const onEnded = () => {
      setIsPlaying(false);
      setCurrentTimeMs(audio.duration ? audio.duration * 1000 : 0);
    };
    const onTimeUpdate = () => {
      setCurrentTimeMs(audio.currentTime * 1000);
    };
    const onWaiting = () => setIsLoading(true);
    const onCanPlay = () => setIsLoading(false);
    const onError = () => {
      setIsPlaying(false);
      setIsLoading(false);
      setError('Формат не поддерживается встроенным плеером или файл недоступен');
    };

    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('error', onError);

    return () => {
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('canplay', onCanPlay);
      audio.removeEventListener('error', onError);
    };
  }, [ensureAudioElement]);

  // Smooth 60fps clock updates while playing
  useEffect(() => {
    if (!isPlaying) {
      stopRaf();
      return;
    }

    const tick = () => {
      if (audioRef.current) {
        setCurrentTimeMs(audioRef.current.currentTime * 1000);
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => stopRaf();
  }, [isPlaying, stopRaf]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopRaf();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.removeAttribute('src');
        audioRef.current.load();
      }
    };
  }, [stopRaf]);

  const loadSourceIfNeeded = useCallback(
    (audio: HTMLAudioElement) => {
      if (!filePath) return false;
      if (loadedPathRef.current !== filePath) {
        setError(null);
        setIsLoading(true);
        audio.src = buildAudioStreamUrl(filePath);
        audio.volume = volume;
        audio.playbackRate = playbackRate;
        loadedPathRef.current = filePath;
      }
      return true;
    },
    [filePath, playbackRate, volume]
  );

  const play = useCallback(async () => {
    if (!filePath) return;
    const audio = ensureAudioElement();
    loadSourceIfNeeded(audio);
    audio.playbackRate = playbackRate;
    try {
      await audio.play();
    } catch (err) {
      setIsPlaying(false);
      setIsLoading(false);
      setError(`Не удалось воспроизвести трек: ${err}`);
    }
  }, [ensureAudioElement, filePath, loadSourceIfNeeded, playbackRate]);

  const pause = useCallback(() => {
    audioRef.current?.pause();
  }, []);

  const togglePlay = useCallback(async () => {
    if (isPlaying) {
      pause();
    } else {
      await play();
    }
  }, [isPlaying, pause, play]);

  const seekToMs = useCallback(
    (ms: number) => {
      if (!filePath) return;
      const audio = ensureAudioElement();
      loadSourceIfNeeded(audio);
      const maxMs = durationMs > 0 ? durationMs : ms;
      const clampedMs = Math.max(0, Math.min(ms, maxMs));
      audio.currentTime = clampedMs / 1000;
      setCurrentTimeMs(clampedMs);
    },
    [durationMs, ensureAudioElement, filePath, loadSourceIfNeeded]
  );

  const seekRelativeMs = useCallback(
    (deltaMs: number) => {
      const current = audioRef.current ? audioRef.current.currentTime * 1000 : currentTimeMs;
      seekToMs(current + deltaMs);
    },
    [currentTimeMs, seekToMs]
  );

  const setVolume = useCallback((vol: number) => {
    const clamped = Math.min(1, Math.max(0, vol));
    setVolumeState(clamped);
    localStorage.setItem(VOLUME_STORAGE_KEY, String(clamped));
    if (audioRef.current) {
      audioRef.current.volume = clamped;
    }
  }, []);

  const setPlaybackRate = useCallback((rate: number) => {
    setPlaybackRateState(rate);
    if (audioRef.current) {
      audioRef.current.playbackRate = rate;
    }
  }, []);

  const stopAndUnload = useCallback(() => {
    stopRaf();
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    loadedPathRef.current = null;
    setIsPlaying(false);
    setIsLoading(false);
    setCurrentTimeMs(0);
  }, [stopRaf]);

  const getAccurateTimeMs = useCallback((): number => {
    if (audioRef.current && loadedPathRef.current === filePath) {
      return Math.max(0, Math.round(audioRef.current.currentTime * 1000));
    }
    return Math.round(currentTimeMs);
  }, [currentTimeMs, filePath]);

  return {
    filePath,
    isPlaying,
    isLoading,
    currentTimeMs,
    durationMs,
    volume,
    playbackRate,
    error,
    getAccurateTimeMs,
    play,
    pause,
    togglePlay,
    seekToMs,
    seekRelativeMs,
    setVolume,
    setPlaybackRate,
    stopAndUnload,
  };
}
