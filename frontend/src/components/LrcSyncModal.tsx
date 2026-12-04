import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  SkipBack,
  Check,
  Save,
  X,
  Timer,
  Eye,
  Edit3,
  Trash2,
  Minus,
  Plus,
  RefreshCw,
} from 'lucide-react';
import { Track } from '../types';
import { AudioClockSource } from '../hooks/useAudioPlayer';
import {
  LrcLine,
  findActiveLineIndex,
  formatPlaybackClock,
  formatTimestampLrc,
  parseLyricsToLines,
  serializeLinesToLrc,
  shiftAllTimestamps,
} from '../utils/lrc';

interface LrcSyncModalProps {
  isOpen: boolean;
  track: Track;
  initialLyrics: string;
  player: AudioClockSource;
  onApply: (syncedLyrics: string) => void;
  onApplyAndSave: (syncedLyrics: string) => Promise<void>;
  onClose: () => void;
}

const SPEED_OPTIONS = [0.75, 0.85, 1, 1.25];

export const LrcSyncModal: React.FC<LrcSyncModalProps> = ({
  isOpen,
  track,
  initialLyrics,
  player,
  onApply,
  onApplyAndSave,
  onClose,
}) => {
  const [lines, setLines] = useState<LrcLine[]>([]);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  const [mode, setMode] = useState<'sync' | 'preview'>('sync');
  const [skipEmptyLines, setSkipEmptyLines] = useState<boolean>(true);
  const [showRawEditor, setShowRawEditor] = useState<boolean>(false);
  const [rawDraft, setRawDraft] = useState<string>('');
  const [isSaving, setIsSaving] = useState<boolean>(false);

  const lineRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // Initialize lines whenever modal opens
  useEffect(() => {
    if (!isOpen) return;
    const parsed = parseLyricsToLines(initialLyrics);
    setLines(parsed);
    setRawDraft(initialLyrics);
    setShowRawEditor(parsed.length === 0);
    setMode('sync');
    const firstUntimed = parsed.findIndex((l) => l.timestampMs === null && l.text.trim().length > 0);
    const firstNonEmpty = parsed.findIndex((l) => l.text.trim().length > 0);
    setActiveIndex(firstUntimed >= 0 ? firstUntimed : Math.max(0, firstNonEmpty));
  }, [isOpen, initialLyrics]);

  const totalMs = player.durationMs > 0 ? player.durationMs : track.properties.duration_seconds * 1000;
  const progress = totalMs > 0 ? Math.min(100, (player.currentTimeMs / totalMs) * 100) : 0;

  const timedCount = useMemo(() => lines.filter((l) => l.timestampMs !== null).length, [lines]);
  const nonEmptyCount = useMemo(() => lines.filter((l) => l.text.trim().length > 0).length, [lines]);

  const previewActiveIndex = useMemo(
    () => (mode === 'preview' ? findActiveLineIndex(lines, player.currentTimeMs) : -1),
    [lines, mode, player.currentTimeMs]
  );

  const highlightedIndex = mode === 'preview' ? previewActiveIndex : activeIndex;

  // Keep active / karaoke line centered in viewport
  useEffect(() => {
    if (!isOpen || highlightedIndex < 0 || highlightedIndex >= lines.length) return;
    const id = lines[highlightedIndex]?.id;
    const el = id ? lineRefs.current.get(id) : undefined;
    if (el) {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [highlightedIndex, isOpen, lines]);

  const findNextTargetIndex = useCallback(
    (fromIndex: number, list: LrcLine[]): number => {
      for (let i = fromIndex + 1; i < list.length; i++) {
        if (!skipEmptyLines || list[i].text.trim().length > 0) {
          return i;
        }
      }
      return Math.min(list.length - 1, fromIndex + 1);
    },
    [skipEmptyLines]
  );

  const findPrevTargetIndex = useCallback(
    (fromIndex: number, list: LrcLine[]): number => {
      for (let i = fromIndex - 1; i >= 0; i--) {
        if (!skipEmptyLines || list[i].text.trim().length > 0) {
          return i;
        }
      }
      return Math.max(0, fromIndex - 1);
    },
    [skipEmptyLines]
  );

  const handleStampCurrentLine = useCallback(() => {
    if (lines.length === 0 || activeIndex < 0 || activeIndex >= lines.length) return;
    const stampedMs = player.getAccurateTimeMs();
    setLines((prev) =>
      prev.map((line, idx) => (idx === activeIndex ? { ...line, timestampMs: stampedMs } : line))
    );
    setActiveIndex((prevIdx) => findNextTargetIndex(prevIdx, lines));
  }, [activeIndex, findNextTargetIndex, lines, player]);

  const handleStepBackAndRewind = useCallback(() => {
    if (lines.length === 0) return;
    const targetIdx =
      activeIndex > 0 && lines[activeIndex]?.timestampMs === null
        ? findPrevTargetIndex(activeIndex, lines)
        : activeIndex;

    const targetLine = lines[targetIdx];
    const jumpBackTo =
      targetLine?.timestampMs !== null && targetLine?.timestampMs !== undefined
        ? Math.max(0, targetLine.timestampMs - 2000)
        : Math.max(0, player.getAccurateTimeMs() - 2000);

    setLines((prev) =>
      prev.map((line, idx) => (idx === targetIdx ? { ...line, timestampMs: null } : line))
    );
    setActiveIndex(targetIdx);
    player.seekToMs(jumpBackTo);
  }, [activeIndex, findPrevTargetIndex, lines, player]);

  const adjustLineTimestamp = (index: number, deltaMs: number) => {
    setLines((prev) =>
      prev.map((line, idx) => {
        if (idx !== index || line.timestampMs === null) return line;
        return { ...line, timestampMs: Math.max(0, line.timestampMs + deltaMs) };
      })
    );
  };

  const clearLineTimestamp = (index: number) => {
    setLines((prev) =>
      prev.map((line, idx) => (idx === index ? { ...line, timestampMs: null } : line))
    );
  };

  const handleClearAllTimestamps = () => {
    setLines((prev) => prev.map((line) => ({ ...line, timestampMs: null })));
    const firstNonEmpty = lines.findIndex((l) => l.text.trim().length > 0);
    setActiveIndex(Math.max(0, firstNonEmpty));
  };

  const handleApplyRawDraft = () => {
    const parsed = parseLyricsToLines(rawDraft);
    setLines(parsed);
    setShowRawEditor(false);
    const firstNonEmpty = parsed.findIndex((l) => l.text.trim().length > 0);
    setActiveIndex(Math.max(0, firstNonEmpty));
  };

  const handleApplyOnly = () => {
    const result = serializeLinesToLrc(lines, false);
    onApply(result);
    onClose();
  };

  const handleSaveToFile = async () => {
    setIsSaving(true);
    try {
      const result = serializeLinesToLrc(lines, false);
      player.stopAndUnload();
      await onApplyAndSave(result);
      onClose();
    } finally {
      setIsSaving(false);
    }
  };

  // Global keyboard shortcuts inside Sync Studio
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTextInput =
        target &&
        (target.tagName === 'TEXTAREA' ||
          (target.tagName === 'INPUT' && (target as HTMLInputElement).type !== 'range'));

      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }

      if (isTextInput || showRawEditor) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (mode === 'sync') {
          handleStampCurrentLine();
        } else {
          void player.togglePlay();
        }
      } else if (e.key === 'p' || e.key === 'P' || e.key === 'з' || e.key === 'З') {
        e.preventDefault();
        void player.togglePlay();
      } else if (e.key === 'Backspace' && mode === 'sync') {
        e.preventDefault();
        handleStepBackAndRewind();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        player.seekRelativeMs(e.shiftKey ? -5000 : -2000);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        player.seekRelativeMs(e.shiftKey ? 5000 : 2000);
      } else if (e.key === 'ArrowUp' && mode === 'sync') {
        e.preventDefault();
        setActiveIndex((prev) => findPrevTargetIndex(prev, lines));
      } else if (e.key === 'ArrowDown' && mode === 'sync') {
        e.preventDefault();
        setActiveIndex((prev) => findNextTargetIndex(prev, lines));
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    findNextTargetIndex,
    findPrevTargetIndex,
    handleStampCurrentLine,
    handleStepBackAndRewind,
    isOpen,
    lines,
    mode,
    onClose,
    player,
    showRawEditor,
  ]);

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/80 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="w-full max-w-4xl h-[88vh] bg-[#16171e] border border-[#2f3240] rounded-xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3 bg-[#1d1f28] border-b border-[#2c2f3c] flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Timer className="w-5 h-5 text-[#39C5BB] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-white truncate">
                Студия отбивки текста (LRC) — {track.metadata.title || track.file_name}
              </h3>
              <p className="text-[11px] text-[#8C90A1] truncate">
                {track.metadata.artist || 'Неизвестный исполнитель'} · Отбито строк: {timedCount} /{' '}
                {nonEmptyCount || lines.length}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {/* Mode Switch */}
            <div className="flex items-center bg-[#121318] border border-[#2a2d3a] rounded-md p-0.5">
              <button
                type="button"
                onClick={() => setMode('sync')}
                className={`flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded cursor-pointer transition-colors ${
                  mode === 'sync' ? 'bg-[#39C5BB] text-black' : 'text-[#A6ABB8] hover:text-white'
                }`}
              >
                <Timer className="w-3.5 h-3.5" />
                <span>Отбивка</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('preview')}
                className={`flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded cursor-pointer transition-colors ${
                  mode === 'preview' ? 'bg-[#39C5BB] text-black' : 'text-[#A6ABB8] hover:text-white'
                }`}
              >
                <Eye className="w-3.5 h-3.5" />
                <span>Караоке-тест</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => {
                if (!showRawEditor) {
                  setRawDraft(serializeLinesToLrc(lines, true));
                }
                setShowRawEditor((v) => !v);
              }}
              className={`flex items-center gap-1 px-2.5 py-1 text-xs rounded border cursor-pointer transition-colors ${
                showRawEditor
                  ? 'bg-[#39C5BB]/15 text-[#39C5BB] border-[#39C5BB]/40'
                  : 'bg-[#252734] text-[#D0D3DF] border-[#353849] hover:bg-[#2f3242]'
              }`}
              title="Редактировать исходный текст строк"
            >
              <Edit3 className="w-3.5 h-3.5" />
              <span>Строки</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded text-[#8E92A2] hover:text-white hover:bg-[#2b2e3c] cursor-pointer"
              title="Закрыть (Esc)"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Built-in Player Controls Bar */}
        <div className="px-5 py-3 bg-[#1a1c24] border-b border-[#292b37] space-y-2.5 shrink-0">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                void player.togglePlay();
              }}
              className="w-9 h-9 rounded-full bg-[#39C5BB] hover:bg-[#48d8ce] text-black flex items-center justify-center shrink-0 cursor-pointer shadow"
              title="Play / Pause (P)"
            >
              {player.isLoading ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : player.isPlaying ? (
                <Pause className="w-4 h-4 fill-current" />
              ) : (
                <Play className="w-4 h-4 fill-current ml-0.5" />
              )}
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                player.seekRelativeMs(-5000);
              }}
              className="px-2 py-1 text-[11px] rounded bg-[#252734] hover:bg-[#313445] text-[#D6D9E4] border border-[#353849] flex items-center gap-1 cursor-pointer"
              title="Назад 5 сек (Shift + ←)"
            >
              <RotateCcw className="w-3 h-3" />
              <span>-5с</span>
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                player.seekRelativeMs(-2000);
              }}
              className="px-2 py-1 text-[11px] rounded bg-[#252734] hover:bg-[#313445] text-[#D6D9E4] border border-[#353849] cursor-pointer"
              title="Назад 2 сек (←)"
            >
              -2с
            </button>

            {/* Current Time + Seek */}
            <div className="flex-1 flex items-center gap-2.5">
              <span className="text-xs font-mono text-[#39C5BB] w-16 text-right shrink-0">
                {formatPlaybackClock(player.currentTimeMs, true)}
              </span>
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
              <span className="text-xs font-mono text-[#7c8092] w-12 shrink-0">
                {formatPlaybackClock(totalMs)}
              </span>
            </div>

            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                player.seekRelativeMs(2000);
              }}
              className="px-2 py-1 text-[11px] rounded bg-[#252734] hover:bg-[#313445] text-[#D6D9E4] border border-[#353849] cursor-pointer"
              title="Вперёд 2 сек (→)"
            >
              +2с
            </button>

            <button
              type="button"
              onClick={(e) => {
                e.currentTarget.blur();
                player.seekRelativeMs(5000);
              }}
              className="px-2 py-1 text-[11px] rounded bg-[#252734] hover:bg-[#313445] text-[#D6D9E4] border border-[#353849] flex items-center gap-1 cursor-pointer"
              title="Вперёд 5 сек (Shift + →)"
            >
              <span>+5с</span>
              <RotateCw className="w-3 h-3" />
            </button>

            {/* Speed */}
            <div className="flex items-center gap-0.5 bg-[#121318] border border-[#2a2d3a] rounded p-0.5">
              {SPEED_OPTIONS.map((rate) => (
                <button
                  key={rate}
                  type="button"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    player.setPlaybackRate(rate);
                  }}
                  className={`px-1.5 py-0.5 text-[10px] font-mono rounded cursor-pointer ${
                    player.playbackRate === rate
                      ? 'bg-[#39C5BB] text-black font-semibold'
                      : 'text-[#8E92A2] hover:text-white'
                  }`}
                >
                  {rate}x
                </button>
              ))}
            </div>
          </div>

          {player.error && (
            <div className="text-xs text-[#ff8080] bg-[#8B0000]/15 border border-[#8B0000]/30 px-3 py-1.5 rounded">
              {player.error}
            </div>
          )}

          {/* Tap & Batch Controls */}
          {!showRawEditor && (
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-2">
                {mode === 'sync' && (
                  <>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.currentTarget.blur();
                        handleStampCurrentLine();
                      }}
                      disabled={lines.length === 0}
                      className="px-4 py-1.5 rounded-md font-semibold text-xs bg-[#39C5BB] hover:bg-[#48d8ce] active:scale-[0.99] text-black flex items-center gap-2 shadow cursor-pointer disabled:opacity-40"
                    >
                      <Timer className="w-4 h-4" />
                      <span>Отбить строку (Space)</span>
                    </button>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.currentTarget.blur();
                        handleStepBackAndRewind();
                      }}
                      disabled={lines.length === 0}
                      className="px-3 py-1.5 rounded-md text-xs font-medium bg-[#252734] hover:bg-[#313445] text-[#E0E2EC] border border-[#36394b] flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                      title="Вернуться к предыдущей строке и откатить аудио на 2 сек (Backspace)"
                    >
                      <SkipBack className="w-3.5 h-3.5 text-[#39C5BB]" />
                      <span>Переотбить (Backspace)</span>
                    </button>
                  </>
                )}
              </div>

              <div className="flex items-center gap-2 text-[11px]">
                <label className="flex items-center gap-1.5 text-[#9EA2B0] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={skipEmptyLines}
                    onChange={(e) => setSkipEmptyLines(e.target.checked)}
                    className="w-3.5 h-3.5 accent-[#39C5BB] cursor-pointer"
                  />
                  <span>Пропускать пустые строки</span>
                </label>

                <div className="h-3.5 w-px bg-[#303342]" />

                <span className="text-[#8E92A2]">Сдвиг всех:</span>
                <button
                  type="button"
                  onClick={() => setLines((prev) => shiftAllTimestamps(prev, -200))}
                  className="px-1.5 py-0.5 rounded bg-[#252734] hover:bg-[#313445] text-[#D0D3DF] border border-[#353849] font-mono cursor-pointer"
                  title="Сдвинуть все таймкоды на 200 мс раньше"
                >
                  -0.2с
                </button>
                <button
                  type="button"
                  onClick={() => setLines((prev) => shiftAllTimestamps(prev, 200))}
                  className="px-1.5 py-0.5 rounded bg-[#252734] hover:bg-[#313445] text-[#D0D3DF] border border-[#353849] font-mono cursor-pointer"
                  title="Сдвинуть все таймкоды на 200 мс позже"
                >
                  +0.2с
                </button>

                {timedCount > 0 && (
                  <button
                    type="button"
                    onClick={handleClearAllTimestamps}
                    className="p-1 rounded text-[#9EA2B0] hover:text-[#ff7070] hover:bg-[#8B0000]/20 cursor-pointer"
                    title="Сбросить все таймкоды"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Main Body: Raw Text Editor OR Sync Timeline */}
        <div className="flex-1 overflow-y-auto p-4 bg-[#121318]">
          {showRawEditor ? (
            <div className="h-full flex flex-col gap-3">
              <p className="text-xs text-[#9EA2B0]">
                Вставьте или отредактируйте строки текста песни (можно с уже имеющимися таймкодами LRC), затем нажмите
                «Загрузить в таймлайн».
              </p>
              <textarea
                value={rawDraft}
                onChange={(e) => setRawDraft(e.target.value)}
                className="flex-1 w-full p-3 bg-[#171820] border border-[#2d303e] focus:border-[#39C5BB] rounded-lg text-xs font-mono text-white outline-none resize-none"
                placeholder="Строка 1&#10;Строка 2&#10;Строка 3..."
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowRawEditor(false)}
                  className="px-3 py-1.5 rounded text-xs text-[#A6ABB8] hover:bg-[#262834] cursor-pointer"
                >
                  Отмена
                </button>
                <button
                  type="button"
                  onClick={handleApplyRawDraft}
                  className="px-4 py-1.5 rounded text-xs font-semibold bg-[#39C5BB] hover:bg-[#48d8ce] text-black cursor-pointer"
                >
                  Загрузить в таймлайн
                </button>
              </div>
            </div>
          ) : lines.length === 0 ? (
            <div className="h-full flex flex-col items-center justify-center text-[#787c8e] gap-2">
              <p className="text-sm">Текст песни пуст</p>
              <button
                type="button"
                onClick={() => setShowRawEditor(true)}
                className="px-3 py-1.5 rounded text-xs bg-[#262834] hover:bg-[#323545] text-[#39C5BB] border border-[#39C5BB]/30 cursor-pointer"
              >
                Вставить текст песни
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              {lines.map((line, idx) => {
                const isActive = idx === highlightedIndex;
                const isEmpty = line.text.trim().length === 0;
                return (
                  <div
                    key={line.id}
                    ref={(el) => {
                      if (el) lineRefs.current.set(line.id, el);
                      else lineRefs.current.delete(line.id);
                    }}
                    onClick={() => {
                      if (mode === 'sync') {
                        setActiveIndex(idx);
                      } else if (line.timestampMs !== null) {
                        player.seekToMs(line.timestampMs);
                      }
                    }}
                    className={`group flex items-center gap-3 px-3 py-2 rounded-lg border transition-all cursor-pointer ${
                      isActive
                        ? 'bg-[#39C5BB]/15 border-[#39C5BB] shadow-sm'
                        : line.timestampMs !== null
                        ? 'bg-[#191b23] border-[#262936] hover:border-[#363a4d]'
                        : 'bg-[#15161c] border-[#20222c] hover:border-[#2e313f]'
                    }`}
                  >
                    <span className="text-[10px] font-mono text-[#626678] w-6 text-right shrink-0">
                      {idx + 1}
                    </span>

                    {/* Timestamp badge (click to jump & verify) */}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (line.timestampMs !== null) {
                          player.seekToMs(Math.max(0, line.timestampMs - 1000));
                        } else if (mode === 'sync') {
                          setActiveIndex(idx);
                        }
                      }}
                      className={`px-2 py-0.5 rounded font-mono text-xs shrink-0 transition-colors cursor-pointer ${
                        line.timestampMs !== null
                          ? 'bg-[#39C5BB]/20 text-[#39C5BB] border border-[#39C5BB]/35 hover:bg-[#39C5BB]/30'
                          : 'bg-[#22242e] text-[#6d7184] border border-[#2d303d]'
                      }`}
                      title={
                        line.timestampMs !== null
                          ? 'Клик — перейти в плеере к этой строке (-1 сек)'
                          : 'Таймкод ещё не задан'
                      }
                    >
                      {line.timestampMs !== null ? formatTimestampLrc(line.timestampMs) : '[--:--.--]'}
                    </button>

                    {/* Line lyric text */}
                    <div
                      className={`flex-1 min-w-0 truncate ${
                        isActive
                          ? 'text-base font-semibold text-white'
                          : isEmpty
                          ? 'text-xs italic text-[#5c6072]'
                          : 'text-sm text-[#D6D9E5]'
                      }`}
                    >
                      {isEmpty ? '(пауза / пустая строка)' : line.text}
                    </div>

                    {/* Fine-tune controls */}
                    {line.timestampMs !== null && (
                      <div
                        className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => adjustLineTimestamp(idx, -100)}
                          className="p-1 rounded bg-[#252836] hover:bg-[#323648] text-[#B8BCCB] cursor-pointer"
                          title="-0.1 сек"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => adjustLineTimestamp(idx, 100)}
                          className="p-1 rounded bg-[#252836] hover:bg-[#323648] text-[#B8BCCB] cursor-pointer"
                          title="+0.1 сек"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => clearLineTimestamp(idx)}
                          className="p-1 rounded bg-[#8B0000]/20 hover:bg-[#8B0000]/40 text-[#ff8080] cursor-pointer"
                          title="Удалить таймкод строки"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-[#1d1f28] border-t border-[#2c2f3c] flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="text-[11px] text-[#8A8E9E]">
            Горячие клавиши: <span className="text-[#D0D3DF] font-mono">Space</span> отбить ·{' '}
            <span className="text-[#D0D3DF] font-mono">P</span> пауза/плей ·{' '}
            <span className="text-[#D0D3DF] font-mono">Backspace</span> переотбить (-2с) ·{' '}
            <span className="text-[#D0D3DF] font-mono">←/→</span> перемотка
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded text-xs text-[#A6ABB8] hover:bg-[#2a2d3a] cursor-pointer"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={handleApplyOnly}
              disabled={lines.length === 0 || isSaving}
              className="px-3.5 py-1.5 rounded text-xs font-medium text-white bg-[#282a37] hover:bg-[#343747] border border-[#3b3f52] flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
            >
              <Check className="w-3.5 h-3.5 text-[#39C5BB]" />
              <span>Применить в поле</span>
            </button>
            <button
              type="button"
              onClick={handleSaveToFile}
              disabled={lines.length === 0 || isSaving}
              className="px-4 py-1.5 rounded text-xs font-semibold text-black bg-[#39C5BB] hover:bg-[#48d8ce] flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
            >
              {isSaving ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              <span>Применить и сохранить в файл</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
