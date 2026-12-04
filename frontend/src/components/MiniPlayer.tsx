import React from 'react';
import { Play, Pause, Volume2, VolumeX, RefreshCw, Disc, Timer } from 'lucide-react';
import { Track } from '../types';
import { AudioClockSource } from '../hooks/useAudioPlayer';
import { formatPlaybackClock } from '../utils/lrc';

interface MiniPlayerProps {
  track: Track | null;
  player: AudioClockSource;
  onOpenLrcSync?: () => void;
}

const SPEED_OPTIONS = [0.75, 0.85, 1, 1.25];

export const MiniPlayer: React.FC<MiniPlayerProps> = ({ track, player, onOpenLrcSync }) => {
  if (!track) return null;

  const totalMs = player.durationMs > 0 ? player.durationMs : track.properties.duration_seconds * 1000;
  const progress = totalMs > 0 ? Math.min(100, (player.currentTimeMs / totalMs) * 100) : 0;

  return (
    <div className="h-12 bg-[#16171d] border-t border-[#282a35] px-4 flex items-center gap-4 shrink-0">
      {/* Track summary */}
      <div className="flex items-center gap-2.5 w-60 min-w-0 shrink-0">
        <div className="w-8 h-8 rounded bg-[#111217] border border-[#2c2f3b] overflow-hidden shrink-0 flex items-center justify-center">
          {track.metadata.artwork_base64 ? (
            <img src={track.metadata.artwork_base64} alt="Cover" className="w-full h-full object-cover" />
          ) : (
            <Disc className="w-4 h-4 text-[#585c6e]" />
          )}
        </div>
        <div className="min-w-0">
          <div className="text-xs font-semibold text-white truncate">
            {track.metadata.title || track.file_name}
          </div>
          <div className="text-[10px] text-[#8A8E9E] truncate">
            {track.metadata.artist || 'Неизвестный исполнитель'}
          </div>
        </div>
      </div>

      {/* Play / Pause */}
      <button
        type="button"
        onClick={() => player.togglePlay()}
        className="w-8 h-8 rounded-full bg-[#39C5BB] hover:bg-[#48d8ce] text-black flex items-center justify-center shrink-0 transition-colors cursor-pointer shadow-sm"
        title={player.isPlaying ? 'Пауза' : 'Воспроизвести трек'}
      >
        {player.isLoading ? (
          <RefreshCw className="w-4 h-4 animate-spin" />
        ) : player.isPlaying ? (
          <Pause className="w-4 h-4 fill-current" />
        ) : (
          <Play className="w-4 h-4 fill-current ml-0.5" />
        )}
      </button>

      {/* Seek bar */}
      <div className="flex-1 flex items-center gap-2.5 min-w-0">
        <span className="text-[11px] font-mono text-[#A8ACBC] w-11 text-right shrink-0">
          {formatPlaybackClock(player.currentTimeMs)}
        </span>
        <div className="relative flex-1 flex items-center">
          <input
            type="range"
            min={0}
            max={Math.max(1, totalMs)}
            value={Math.min(player.currentTimeMs, Math.max(1, totalMs))}
            onChange={(e) => player.seekToMs(Number(e.target.value))}
            className="w-full h-1.5 accent-[#39C5BB] bg-[#2a2d3a] rounded-lg cursor-pointer"
            style={{
              background: `linear-gradient(to right, #39C5BB ${progress}%, #2a2d3a ${progress}%)`,
            }}
          />
        </div>
        <span className="text-[11px] font-mono text-[#7c8092] w-11 shrink-0">
          {formatPlaybackClock(totalMs)}
        </span>
      </div>

      {/* Error indicator if codec unsupported */}
      {player.error && (
        <span className="text-[11px] text-[#f87171] max-w-52 truncate" title={player.error}>
          {player.error}
        </span>
      )}

      {/* Playback speed */}
      <div className="hidden md:flex items-center gap-1 bg-[#111217] border border-[#292b37] rounded px-1 py-0.5">
        {SPEED_OPTIONS.map((rate) => (
          <button
            key={rate}
            type="button"
            onClick={() => player.setPlaybackRate(rate)}
            className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer transition-colors ${
              player.playbackRate === rate
                ? 'bg-[#39C5BB] text-black font-semibold'
                : 'text-[#8E92A2] hover:text-white'
            }`}
            title={`Скорость ${rate}x`}
          >
            {rate}x
          </button>
        ))}
      </div>

      {/* Volume */}
      <div className="flex items-center gap-1.5 w-28 shrink-0">
        <button
          type="button"
          onClick={() => player.setVolume(player.volume > 0 ? 0 : 0.85)}
          className="text-[#9EA2B0] hover:text-white cursor-pointer"
          title={player.volume === 0 ? 'Включить звук' : 'Выключить звук'}
        >
          {player.volume === 0 ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
        </button>
        <input
          type="range"
          min={0}
          max={1}
          step={0.02}
          value={player.volume}
          onChange={(e) => player.setVolume(Number(e.target.value))}
          className="w-full h-1 accent-[#39C5BB] bg-[#2a2d3a] rounded cursor-pointer"
        />
      </div>

      {/* Quick open LRC Sync Studio */}
      {onOpenLrcSync && (
        <button
          type="button"
          onClick={onOpenLrcSync}
          className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded bg-[#262834] hover:bg-[#323545] text-[#39C5BB] border border-[#39C5BB]/30 transition-colors cursor-pointer shrink-0"
          title="Открыть студию отбивки текста (LRC)"
        >
          <Timer className="w-3.5 h-3.5" />
          <span>Отбить LRC</span>
        </button>
      )}
    </div>
  );
};
