import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AppWindow,
  ArrowUp,
  Clipboard,
  Copy,
  Download,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  HardDrive,
  Keyboard,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  PhoneOff,
  Power,
  RefreshCw,
  RotateCcw,
  Send,
  Settings,
  Terminal,
  Trash2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import type {
  BatchActionType,
  FramePayload,
  MachineRecord,
  QualityPreset,
  QuickAppTarget,
  RemoteFileDownloadResult,
  RemoteFileEntry,
  RemoteFsActionResult,
  RemoteFsListResult,
  RemoteInputEvent,
  RemoteProcessEntry,
  RemoteProcessListResult,
  RemoteTerminalResult,
  SessionStreamStats,
  SpecialKeyCombo,
} from '../../shared/protocol.ts';
import { VDeskIconMark } from './VDeskLogo.tsx';
import { RemoteSessionIndicator } from './RemoteSessionIndicator.tsx';

type ToolDrawerTab = 'none' | 'files' | 'terminal' | 'processes' | 'apps' | 'clipboard';

export interface BinaryFramePacket {
  machineId: string;
  monitorIndex: number;
  width: number;
  height: number;
  rx: number;
  ry: number;
  rw: number;
  rh: number;
  isFull: boolean;
  timestamp: number;
  jpegBytes: Uint8Array;
}

interface RemoteSessionViewProps {
  machine: MachineRecord;
  consentPending?: boolean;
  latestFrame: FramePayload | null;
  sessionRttMs?: number | null;
  sessionStreamStats?: SessionStreamStats | null;
  onRegisterFrameHandler?: (handler: ((pkt: BinaryFramePacket) => void) | null) => void;
  onFrameAck?: (machineId: string, ts: number, congested?: boolean) => void;
  onRequestKeyframe?: (machineId: string) => void;
  remoteClipboard: string | null;
  fsListResult: RemoteFsListResult | null;
  fsDownloadResult: RemoteFileDownloadResult | null;
  fsActionResult: RemoteFsActionResult | null;
  terminalResults: RemoteTerminalResult[];
  processListResult: RemoteProcessListResult | null;
  onSendInput: (event: RemoteInputEvent) => void;
  onUpdateConfig: (monitorIndex: number, quality: QualityPreset, hideRemoteCursor?: boolean) => void;
  onToggleLock: (shouldLock: boolean) => void;
  onPowerAction: (action: Extract<BatchActionType, 'reboot_os' | 'shutdown_os'>) => void;
  onRequestFsList: (path?: string) => void;
  onRequestFsDownload: (path: string) => void;
  onRequestFsUpload: (dirPath: string, fileName: string, dataBase64: string) => void;
  onRequestFsDelete: (path: string) => void;
  onRequestFsMkdir: (path: string) => void;
  onRequestFsOpen: (path: string) => void;
  onExecCommand: (command: string, cwd?: string) => void;
  onRequestProcesses: () => void;
  onKillProcess: (pid: number) => void;
  onDisconnect: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const RemoteSessionView: React.FC<RemoteSessionViewProps> = ({
  machine,
  consentPending = false,
  latestFrame,
  sessionRttMs = null,
  sessionStreamStats = null,
  onRegisterFrameHandler,
  onFrameAck,
  onRequestKeyframe,
  remoteClipboard,
  fsListResult,
  fsDownloadResult,
  fsActionResult,
  terminalResults,
  processListResult,
  onSendInput,
  onUpdateConfig,
  onToggleLock,
  onPowerAction,
  onRequestFsList,
  onRequestFsDownload,
  onRequestFsUpload,
  onRequestFsDelete,
  onRequestFsMkdir,
  onRequestFsOpen,
  onExecCommand,
  onRequestProcesses,
  onKillProcess,
  onDisconnect,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportWrapRef = useRef<HTMLDivElement>(null);
  const screenCanvasRef = useRef<HTMLCanvasElement>(null);
  const localCursorRef = useRef<HTMLDivElement>(null);
  const localCursorPosRef = useRef<{ normX: number; normY: number; visible: boolean }>({ normX: 0.5, normY: 0.5, visible: false });
  const trailingMoveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingMoveCoordsRef = useRef<{ x: number; y: number; monitorIndex: number } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const terminalEndRef = useRef<HTMLDivElement>(null);
  const lastMoveSentRef = useRef<number>(0);

  const frameQueueRef = useRef<BinaryFramePacket[]>([]);
  const decodingRef = useRef(false);
  const canvasSyncedRef = useRef(false);
  const lastKeyReqAtRef = useRef(0);
  const lastFrameAtRef = useRef(0);
  const sessionAttachedAtRef = useRef(Date.now());
  const unmountedRef = useRef(false);
  const scaleModeRef = useRef<'fit' | 'actual'>('fit');
  const monitorIndexRef = useRef(0);

  const [monitorIndex, setMonitorIndex] = useState(0);
  const [quality, setQuality] = useState<QualityPreset>('balanced');
  const [scaleMode, setScaleMode] = useState<'fit' | 'actual'>('fit');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [activeTool, setActiveTool] = useState<ToolDrawerTab>('none');
  const [inputEnabled, setInputEnabled] = useState(true);
  const [predictiveCursorEnabled, setPredictiveCursorEnabled] = useState(true);
  const [hasVideoFrame, setHasVideoFrame] = useState(false);
  const [indicatorReplayKey, setIndicatorReplayKey] = useState(0);
  const wasConsentPendingRef = useRef(consentPending);

  const [clipboardDraft, setClipboardDraft] = useState('');
  const [cmdDraft, setCmdDraft] = useState('');
  const [customAppCmd, setCustomAppCmd] = useState('');
  const [newFolderName, setNewFolderName] = useState('');
  const [showNewFolder, setShowNewFolder] = useState(false);
  const [pendingDeletePath, setPendingDeletePath] = useState<string | null>(null);
  const [pendingPowerAction, setPendingPowerAction] = useState<'reboot_os' | 'shutdown_os' | null>(null);
  const [fsStatusMsg, setFsStatusMsg] = useState<string | null>(null);

  const updateCanvasFit = React.useCallback(() => {
    const canvas = screenCanvasRef.current;
    const wrap = viewportWrapRef.current;
    if (!canvas || !wrap || canvas.width <= 0 || canvas.height <= 0) return;
    if (scaleModeRef.current === 'actual') {
      canvas.style.width = `${canvas.width}px`;
      canvas.style.height = `${canvas.height}px`;
      return;
    }
    const maxW = Math.max(100, wrap.clientWidth - 24);
    const maxH = Math.max(100, wrap.clientHeight - 24);
    const ratio = Math.min(maxW / canvas.width, maxH / canvas.height);
    canvas.style.width = `${Math.floor(canvas.width * ratio)}px`;
    canvas.style.height = `${Math.floor(canvas.height * ratio)}px`;
  }, []);

  useEffect(() => {
    scaleModeRef.current = scaleMode;
    updateCanvasFit();
  }, [scaleMode, updateCanvasFit]);

  useEffect(() => {
    const wrap = viewportWrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => updateCanvasFit());
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [updateCanvasFit]);

  useEffect(() => {
    if (hasVideoFrame) {
      updateCanvasFit();
      if (activeTool === 'none') {
        screenCanvasRef.current?.focus();
      }
    }
  }, [hasVideoFrame, activeTool, updateCanvasFit]);

  useEffect(() => {
    unmountedRef.current = false;
    canvasSyncedRef.current = false;
    frameQueueRef.current = [];
    monitorIndexRef.current = 0;
    lastFrameAtRef.current = 0;
    sessionAttachedAtRef.current = Date.now();
    setMonitorIndex(0);
    setHasVideoFrame(false);
    setIndicatorReplayKey((k) => k + 1);
    return () => {
      unmountedRef.current = true;
      frameQueueRef.current = [];
    };
  }, [machine.id]);

  useEffect(() => {
    if (consentPending || !onRequestKeyframe) return;
    const timer = window.setInterval(() => {
      if (unmountedRef.current) return;
      const now = Date.now();
      const sinceAttach = now - sessionAttachedAtRef.current;
      const lastDrawn = lastFrameAtRef.current;
      const shouldRecover =
        (lastDrawn === 0 && sinceAttach > 2200) ||
        (lastDrawn > 0 && now - lastDrawn > 6000);
      if (shouldRecover && now - lastKeyReqAtRef.current > 2000) {
        lastKeyReqAtRef.current = now;
        onRequestKeyframe(machine.id);
      }
    }, 2000);
    return () => window.clearInterval(timer);
  }, [machine.id, consentPending, onRequestKeyframe]);

  useEffect(() => {
    if (consentPending) {
      wasConsentPendingRef.current = true;
    } else if (wasConsentPendingRef.current && hasVideoFrame) {
      wasConsentPendingRef.current = false;
      setIndicatorReplayKey((k) => k + 1);
    }
  }, [consentPending, hasVideoFrame]);

  useEffect(() => {
    if (!onRegisterFrameHandler) return;

    const drainQueue = async () => {
      if (decodingRef.current || unmountedRef.current) return;
      decodingRef.current = true;
      try {
        while (frameQueueRef.current.length > 0 && !unmountedRef.current) {
          const batch = frameQueueRef.current.splice(0, 16);
          const decoded = await Promise.all(
            batch.map(async (pkt) => {
              const canvas = screenCanvasRef.current;
              if (!canvas || !pkt.width || !pkt.height || !pkt.rw || !pkt.rh) {
                return { pkt, bmp: null as ImageBitmap | null, bad: true };
              }
              try {
                const blob = new Blob([pkt.jpegBytes as Uint8Array<ArrayBuffer>], { type: 'image/jpeg' });
                const bmp = await createImageBitmap(blob);
                return { pkt, bmp, bad: false };
              } catch {
                return { pkt, bmp: null as ImageBitmap | null, bad: true };
              }
            })
          );

          if (unmountedRef.current) {
            for (const item of decoded) item.bmp?.close();
            break;
          }

          let lastAckTs = 0;
          let needKey = false;
          for (const { pkt, bmp, bad } of decoded) {
            const targetCanvas = screenCanvasRef.current;
            if (!bmp || bad || !targetCanvas) {
              bmp?.close();
              if (!pkt.isFull) {
                canvasSyncedRef.current = false;
                needKey = true;
              }
              lastAckTs = pkt.timestamp;
              continue;
            }

            const sizeChanged = targetCanvas.width !== pkt.width || targetCanvas.height !== pkt.height;
            if (!pkt.isFull && (sizeChanged || !canvasSyncedRef.current)) {
              bmp.close();
              needKey = true;
              lastAckTs = pkt.timestamp;
              continue;
            }

            if (sizeChanged) {
              targetCanvas.width = pkt.width;
              targetCanvas.height = pkt.height;
              canvasSyncedRef.current = false;
              updateCanvasFit();
            }

            const ctx = targetCanvas.getContext('2d', { alpha: false });
            if (ctx) {
              if (pkt.isFull) {
                ctx.drawImage(bmp, 0, 0, pkt.width, pkt.height);
                canvasSyncedRef.current = true;
              } else {
                ctx.drawImage(bmp, pkt.rx, pkt.ry, pkt.rw, pkt.rh);
              }
            }
            bmp.close();
            lastFrameAtRef.current = Date.now();
            lastAckTs = pkt.timestamp;
          }

          if (lastFrameAtRef.current > 0) {
            setHasVideoFrame((prev) => (prev ? prev : true));
          }
          if (lastAckTs > 0) {
            onFrameAck?.(machine.id, lastAckTs, frameQueueRef.current.length >= 14);
          }
          if (needKey) {
            const now = Date.now();
            if (now - lastKeyReqAtRef.current > 280) {
              lastKeyReqAtRef.current = now;
              onRequestKeyframe?.(machine.id);
            }
          }
        }
      } finally {
        decodingRef.current = false;
        if (frameQueueRef.current.length > 0 && !unmountedRef.current) {
          void drainQueue();
        }
      }
    };

    onRegisterFrameHandler((pkt) => {
      if (unmountedRef.current || pkt.machineId !== machine.id || pkt.monitorIndex !== monitorIndexRef.current) return;
      if (pkt.isFull) {
        frameQueueRef.current = [pkt];
      } else if (!canvasSyncedRef.current && frameQueueRef.current.length === 0) {
        onFrameAck?.(machine.id, pkt.timestamp, false);
        const now = Date.now();
        if (now - lastKeyReqAtRef.current > 280) {
          lastKeyReqAtRef.current = now;
          onRequestKeyframe?.(machine.id);
        }
        return;
      } else if (frameQueueRef.current.length >= 36) {
        frameQueueRef.current = [];
        canvasSyncedRef.current = false;
        onFrameAck?.(machine.id, pkt.timestamp, true);
        const now = Date.now();
        if (now - lastKeyReqAtRef.current > 280) {
          lastKeyReqAtRef.current = now;
          onRequestKeyframe?.(machine.id);
        }
        return;
      } else {
        frameQueueRef.current.push(pkt);
      }
      void drainQueue();
    });

    return () => onRegisterFrameHandler(null);
  }, [machine.id, onRegisterFrameHandler, onFrameAck, onRequestKeyframe, updateCanvasFit]);

  useEffect(() => {
    if (!latestFrame?.dataUrl) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled || !screenCanvasRef.current) return;
      const canvas = screenCanvasRef.current;
      const w = latestFrame.width || img.naturalWidth || 1280;
      const h = latestFrame.height || img.naturalHeight || 720;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        updateCanvasFit();
      }
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx?.drawImage(img, 0, 0, w, h);
      canvasSyncedRef.current = true;
      lastFrameAtRef.current = Date.now();
      setHasVideoFrame((prev) => (prev ? prev : true));
    };
    img.src = latestFrame.dataUrl;
    return () => {
      cancelled = true;
    };
  }, [latestFrame]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    if (activeTool === 'files' && !fsListResult) {
      onRequestFsList();
    } else if (activeTool === 'processes') {
      onRequestProcesses();
    }
  }, [activeTool, fsListResult, onRequestFsList, onRequestProcesses]);

  useEffect(() => {
    if (!fsDownloadResult) return;
    if (fsDownloadResult.error) {
      setFsStatusMsg(fsDownloadResult.error);
      return;
    }
    try {
      const binaryStr = atob(fsDownloadResult.dataBase64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const blob = new Blob([bytes]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fsDownloadResult.fileName;
      a.click();
      URL.revokeObjectURL(url);
      setFsStatusMsg(`Baixado: ${fsDownloadResult.fileName}`);
    } catch {
      setFsStatusMsg('Falha ao salvar arquivo baixado.');
    }
  }, [fsDownloadResult]);

  useEffect(() => {
    if (!fsActionResult) return;
    if (fsActionResult.ok) {
      setFsStatusMsg(
        fsActionResult.action === 'upload'
          ? 'Arquivo enviado com sucesso.'
          : fsActionResult.action === 'delete'
            ? 'Item removido.'
            : fsActionResult.action === 'mkdir'
              ? 'Pasta criada.'
              : 'Item aberto na estação.'
      );
      if (fsListResult?.currentPath && fsActionResult.action !== 'open') {
        onRequestFsList(fsListResult.currentPath);
      }
    } else if (fsActionResult.error) {
      setFsStatusMsg(fsActionResult.error);
    }
  }, [fsActionResult]);

  useEffect(() => {
    terminalEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [terminalResults]);

  const toggleTool = (tab: ToolDrawerTab) => {
    setActiveTool((curr) => (curr === tab ? 'none' : tab));
  };

  const toggleFullscreen = async () => {
    if (!containerRef.current) return;
    if (!document.fullscreenElement) {
      await containerRef.current.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  };

  // Agent can explicitly report cursorHidden: false (e.g., PowerShell fallback).
  // Degrade gracefully to embedded cursor so we never show a duplicate cursor.
  const remoteCursorConfirmedEmbedded = sessionStreamStats?.cursorHidden === false;
  const predictiveCursorActive =
    predictiveCursorEnabled && inputEnabled && hasVideoFrame && !remoteCursorConfirmedEmbedded;

  const positionLocalCursorFromNorm = React.useCallback((normX: number, normY: number, visible: boolean) => {
    const el = localCursorRef.current;
    const canvas = screenCanvasRef.current;
    const wrap = viewportWrapRef.current;
    if (!el || !canvas || !wrap) return;
    if (!visible) {
      el.style.opacity = '0';
      return;
    }
    const cRect = canvas.getBoundingClientRect();
    const wRect = wrap.getBoundingClientRect();
    if (cRect.width <= 0 || cRect.height <= 0) return;
    const left = cRect.left - wRect.left + wrap.scrollLeft + normX * cRect.width;
    const top = cRect.top - wRect.top + wrap.scrollTop + normY * cRect.height;
    el.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    el.style.opacity = '1';
  }, []);

  useEffect(() => {
    const syncCursor = () => {
      const st = localCursorPosRef.current;
      positionLocalCursorFromNorm(st.normX, st.normY, st.visible && predictiveCursorActive);
    };
    window.addEventListener('resize', syncCursor);
    return () => {
      window.removeEventListener('resize', syncCursor);
      if (trailingMoveTimerRef.current) {
        clearTimeout(trailingMoveTimerRef.current);
        trailingMoveTimerRef.current = null;
      }
    };
  }, [positionLocalCursorFromNorm, predictiveCursorActive]);

  const handleTogglePredictiveCursor = () => {
    setPredictiveCursorEnabled((prev) => {
      const next = !prev;
      onUpdateConfig(monitorIndexRef.current, quality, next && inputEnabled);
      return next;
    });
  };

  const handleMonitorChange = (idx: number) => {
    monitorIndexRef.current = idx;
    setMonitorIndex(idx);
    frameQueueRef.current = [];
    canvasSyncedRef.current = false;
    lastFrameAtRef.current = 0;
    sessionAttachedAtRef.current = Date.now();
    onUpdateConfig(idx, quality, predictiveCursorEnabled && inputEnabled);
  };

  const handleQualityChange = (q: QualityPreset) => {
    setQuality(q);
    onUpdateConfig(monitorIndexRef.current, q, predictiveCursorEnabled && inputEnabled);
  };

  const getNormalizedCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0.5, y: 0.5 };
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const mapButton = (btn: number): 'left' | 'middle' | 'right' => {
    if (btn === 1) return 'middle';
    if (btn === 2) return 'right';
    return 'left';
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { x, y } = getNormalizedCoords(e);
    localCursorPosRef.current = { normX: x, normY: y, visible: true };
    if (predictiveCursorActive) {
      positionLocalCursorFromNorm(x, y, true);
    }
    if (!inputEnabled) return;
    const now = performance.now();
    if (now - lastMoveSentRef.current < 24) {
      // Queue trailing coordinate so stopping the mouse always converges exactly with the remote cursor
      pendingMoveCoordsRef.current = { x, y, monitorIndex: monitorIndexRef.current };
      if (!trailingMoveTimerRef.current) {
        trailingMoveTimerRef.current = setTimeout(() => {
          trailingMoveTimerRef.current = null;
          const last = pendingMoveCoordsRef.current;
          pendingMoveCoordsRef.current = null;
          if (last) {
            lastMoveSentRef.current = performance.now();
            onSendInput({ type: 'mousemove', x: last.x, y: last.y, monitorIndex: last.monitorIndex });
          }
        }, 28);
      }
      return;
    }
    if (trailingMoveTimerRef.current) {
      clearTimeout(trailingMoveTimerRef.current);
      trailingMoveTimerRef.current = null;
      pendingMoveCoordsRef.current = null;
    }
    lastMoveSentRef.current = now;
    onSendInput({ type: 'mousemove', x, y, monitorIndex: monitorIndexRef.current });
  };

  const handleMouseLeaveCanvas = () => {
    localCursorPosRef.current.visible = false;
    positionLocalCursorFromNorm(0, 0, false);
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!inputEnabled) return;
    e.currentTarget.focus();
    const { x, y } = getNormalizedCoords(e);
    onSendInput({
      type: 'mousedown',
      x,
      y,
      button: mapButton(e.button),
      monitorIndex: monitorIndexRef.current,
    });
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!inputEnabled) return;
    const { x, y } = getNormalizedCoords(e);
    onSendInput({
      type: 'mouseup',
      x,
      y,
      button: mapButton(e.button),
      monitorIndex: monitorIndexRef.current,
    });
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (!inputEnabled) return;
    const { x, y } = getNormalizedCoords(e);
    onSendInput({ type: 'wheel', deltaY: e.deltaY, x, y, monitorIndex: monitorIndexRef.current });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!inputEnabled || activeTool !== 'none') return;
    e.preventDefault();
    onSendInput({
      type: 'keydown',
      key: e.key,
      code: e.code,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    });
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!inputEnabled || activeTool !== 'none') return;
    e.preventDefault();
    onSendInput({
      type: 'keyup',
      key: e.key,
      code: e.code,
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    });
  };

  const handleSendClipboard = (e: React.FormEvent) => {
    e.preventDefault();
    if (!clipboardDraft) return;
    onSendInput({ type: 'clipboard_set', text: clipboardDraft });
    setClipboardDraft('');
  };

  const handleUploadFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !fsListResult?.currentPath) return;
    if (file.size > 20 * 1024 * 1024) {
      setFsStatusMsg('Limite de 20 MB por arquivo enviado.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const b64 = result.includes(',') ? result.split(',')[1] : '';
      onRequestFsUpload(fsListResult.currentPath, file.name, b64);
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleCreateFolderSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || !fsListResult?.currentPath) return;
    const sep = fsListResult.currentPath.includes('\\') ? '\\' : '/';
    const base = fsListResult.currentPath.endsWith(sep)
      ? fsListResult.currentPath
      : `${fsListResult.currentPath}${sep}`;
    onRequestFsMkdir(`${base}${trimmed}`);
    setNewFolderName('');
    setShowNewFolder(false);
  };

  const handleExecSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = cmdDraft.trim();
    if (!cmd) return;
    const lastCwd = terminalResults[terminalResults.length - 1]?.cwd;
    onExecCommand(cmd, lastCwd);
    setCmdDraft('');
  };

  const sendCombo = (combo: SpecialKeyCombo) => {
    onSendInput({ type: 'special_key', combo });
  };

  const launchApp = (app: QuickAppTarget | 'custom', command?: string) => {
    onSendInput({ type: 'launch_app', app, command });
  };

  const monitors =
    machine.monitors.length > 0
      ? machine.monitors
      : [{ index: 0, name: 'Monitor 1', width: 1920, height: 1080, primary: true }];

  return (
    <div
      ref={containerRef}
      className="fixed inset-0 z-50 bg-[#090B0E] text-[#F3F4F6] flex flex-col select-none"
    >
      {/* Top Session Control Bar */}
      <header className="bg-[#111319] border-b border-[#222733] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={() => setIndicatorReplayKey((k) => k + 1)}
            aria-label="Reproduzir indicador visual de acesso remoto"
            title="Reproduzir alerta visual de conexão"
            className="shrink-0 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#10B981] cursor-pointer"
          >
            <VDeskIconMark size={28} />
          </button>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-bold text-[#F3F4F6] font-mono truncate">
                {machine.alias ? `${machine.alias} (${machine.hostname})` : machine.hostname}
              </span>
              <span className="text-xs text-[#34D399] font-medium whitespace-nowrap">
                · Acesso Total Ativo
              </span>
            </div>
            <p className="text-xs text-[#9CA3AF] truncate">
              Usuário: {machine.windowsUser || 'N/A'} · IP:{' '}
              <span className="font-mono">{machine.ipAddress}</span>
              {sessionRttMs !== null && (
                <>
                  {' '}
                  · <span className="font-mono tabular-nums text-[#D1D5DB]">{sessionRttMs} ms</span>
                </>
              )}
              {(sessionStreamStats?.captureEngine || machine.captureEngine) && (
                <>
                  {' '}
                  ·{' '}
                  <span
                    className={`font-mono font-semibold uppercase ${
                      (sessionStreamStats?.captureEngine || machine.captureEngine) === 'dxgi'
                        ? 'text-[#34D399]'
                        : 'text-[#FBBF24]'
                    }`}
                    title={
                      (sessionStreamStats?.fallbackReason || machine.captureFallbackReason)
                        ? `Fallback: ${sessionStreamStats?.fallbackReason || machine.captureFallbackReason}`
                        : 'Modo de captura ativo'
                    }
                  >
                    {sessionStreamStats?.captureEngine || machine.captureEngine}
                  </span>
                  {typeof (sessionStreamStats?.rawCapMs ?? sessionStreamStats?.avgCapMs ?? machine.captureMs) === 'number' && (
                    <span className="font-mono tabular-nums text-[#D1D5DB]">
                      {' '}
                      {Math.round((sessionStreamStats?.rawCapMs ?? sessionStreamStats?.avgCapMs ?? machine.captureMs ?? 0) * 10) / 10}ms
                    </span>
                  )}
                </>
              )}
            </p>
          </div>
        </div>

        {/* Multi-Monitor Switcher + Full Control Tools */}
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Monitor Switcher */}
          <div className="flex items-center gap-1 bg-[#0C0E13] p-1 rounded-lg border border-[#222733]">
            {monitors.map((mon, idx) => (
              <button
                key={mon.index}
                onClick={() => handleMonitorChange(idx)}
                className={`inline-flex items-center gap-1 px-2 py-1 text-xs rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                  monitorIndex === idx
                    ? 'bg-[#10B981] text-[#05130D] font-bold'
                    : 'font-medium text-[#9CA3AF] hover:text-[#F3F4F6]'
                }`}
                title={`${mon.name} (${mon.width}x${mon.height})`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>M{idx + 1}</span>
              </button>
            ))}
          </div>

          <select
            value={quality}
            onChange={(e) => handleQualityChange(e.target.value as QualityPreset)}
            aria-label="Qualidade de transmissão"
            className="px-2 py-1.5 text-xs font-medium bg-[#0C0E13] border border-[#222733] text-[#D1D5DB] rounded-lg focus:outline-none focus:border-[#10B981]"
          >
            <option value="low">Baixa Latência</option>
            <option value="balanced">Balanceada</option>
            <option value="high">Alta Nitidez</option>
          </select>

          <button
            onClick={() => setScaleMode((m) => (m === 'fit' ? 'actual' : 'fit'))}
            className="px-2.5 py-1.5 text-xs font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB] rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            {scaleMode === 'fit' ? 'Ajustar Tela' : 'Escala 1:1'}
          </button>

          <button
            onClick={() =>
              setInputEnabled((v) => {
                const next = !v;
                onUpdateConfig(monitorIndexRef.current, quality, next && predictiveCursorEnabled);
                return next;
              })
            }
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              inputEnabled
                ? 'bg-[#1A1E27] hover:bg-[#232836] border-[#2D3342] text-[#F3F4F6]'
                : 'bg-[#2A1215] border-[#7F1D1D] text-[#FCA5A5]'
            }`}
            title="Alternar envio de mouse e teclado"
          >
            <Keyboard className="w-3.5 h-3.5" />
            <span>{inputEnabled ? 'Controle On' : 'Somente Ver'}</span>
          </button>

          <button
            onClick={handleTogglePredictiveCursor}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              predictiveCursorEnabled
                ? remoteCursorConfirmedEmbedded
                  ? 'bg-[#1A1E27] border-[#F59E0B]/60 text-[#FBBF24]'
                  : 'bg-[#10B981]/15 border-[#10B981]/60 text-[#34D399]'
                : 'bg-[#1A1E27] hover:bg-[#232836] border-[#2D3342] text-[#9CA3AF]'
            }`}
            title={
              remoteCursorConfirmedEmbedded
                ? 'Cursor local indisponível neste modo de captura (usando cursor remoto)'
                : predictiveCursorEnabled
                  ? 'Cursor preditivo local ativo (zero delay visual)'
                  : 'Ativar cursor preditivo local'
            }
          >
            <MousePointer2 className="w-3.5 h-3.5" />
            <span>Cursor Local</span>
          </button>

          <button
            onClick={() => toggleTool('apps')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTool === 'apps'
                ? 'bg-[#10B981] text-[#05130D] font-bold'
                : 'font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB]'
            }`}
          >
            <AppWindow className="w-3.5 h-3.5" />
            <span>Apps & Atalhos</span>
          </button>

          <button
            onClick={() => toggleTool('files')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTool === 'files'
                ? 'bg-[#10B981] text-[#05130D] font-bold'
                : 'font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB]'
            }`}
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>Arquivos</span>
          </button>

          <button
            onClick={() => toggleTool('terminal')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTool === 'terminal'
                ? 'bg-[#10B981] text-[#05130D] font-bold'
                : 'font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB]'
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
            <span>Terminal</span>
          </button>

          <button
            onClick={() => toggleTool('processes')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTool === 'processes'
                ? 'bg-[#10B981] text-[#05130D] font-bold'
                : 'font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB]'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Processos</span>
          </button>

          <button
            onClick={() => toggleTool('clipboard')}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              activeTool === 'clipboard'
                ? 'bg-[#10B981] text-[#05130D] font-bold'
                : 'font-medium bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB]'
            }`}
          >
            <Clipboard className="w-3.5 h-3.5" />
            <span>Clipboard</span>
          </button>

          <button
            onClick={() => onToggleLock(!machine.locked)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors cursor-pointer whitespace-nowrap ${
              machine.locked
                ? 'bg-[#10B981] hover:bg-[#34D399] text-[#05130D] font-bold'
                : 'bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB]'
            }`}
          >
            {machine.locked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
            <span>{machine.locked ? 'Desbloquear' : 'Bloquear'}</span>
          </button>

          <button
            onClick={() => void toggleFullscreen()}
            className="p-1.5 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB] rounded-lg transition-colors cursor-pointer"
            title={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
          >
            {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>

          <button
            onClick={onDisconnect}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#DC2626] hover:bg-[#B91C1C] text-white rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          >
            <PhoneOff className="w-3.5 h-3.5" />
            <span>Encerrar</span>
          </button>
        </div>
      </header>

      {/* Main Content Area: Remote Screen + Optional Tool Drawer */}
      <div className="flex-1 min-h-0 flex">
        {/* Remote Desktop Frame Viewport */}
        <div
          ref={viewportWrapRef}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          className={`relative flex-1 flex items-center justify-center p-3 outline-none bg-[#030A07] ${
            scaleMode === 'actual' ? 'overflow-auto' : 'overflow-hidden'
          }`}
        >
          <canvas
            ref={screenCanvasRef}
            tabIndex={0}
            onContextMenu={(e) => e.preventDefault()}
            onMouseMove={handleMouseMove}
            onMouseLeave={handleMouseLeaveCanvas}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onWheel={handleWheel}
            className={`border border-[#262B36] rounded-md shadow-2xl outline-none ${
              predictiveCursorActive ? 'cursor-none' : 'cursor-default'
            } ${hasVideoFrame ? '' : 'hidden'}`}
          />
          <div
            ref={localCursorRef}
            aria-hidden="true"
            className="absolute top-0 left-0 pointer-events-none z-40 transition-none"
            style={{ opacity: 0, willChange: 'transform' }}
          >
            <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
              <path
                d="M2 1.5L16.5 9.2L9.8 11.1L7.3 17.5L2 1.5Z"
                fill="#FFFFFF"
                stroke="#05130D"
                strokeWidth="1.5"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <RemoteSessionIndicator
            hasVideoFrame={hasVideoFrame}
            replayKey={indicatorReplayKey}
            onReplay={() => setIndicatorReplayKey((k) => k + 1)}
          />
          {!hasVideoFrame && consentPending && (
            <p className="relative z-30 mt-64 text-xs text-[#9CA3AF] text-center max-w-md px-4 pointer-events-none">
              Aguardando permissão na estação {machine.hostname}...
            </p>
          )}
        </div>

        {/* Full-Access Side Drawer */}
        {activeTool !== 'none' && (
          <aside className="w-full max-w-[440px] bg-[#111319] border-l border-[#222733] flex flex-col shrink-0 select-text">
            <div className="px-4 py-3 border-b border-[#222733] flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-[#F3F4F6]">
                {activeTool === 'apps' && 'Aplicativos, Atalhos e Energia'}
                {activeTool === 'files' && 'Gerenciador de Arquivos Remoto'}
                {activeTool === 'terminal' && 'Terminal Remoto (PowerShell / Shell)'}
                {activeTool === 'processes' && 'Processos e Aplicativos Ativos'}
                {activeTool === 'clipboard' && 'Área de Transferência Bidirecional'}
              </span>
              <button
                onClick={() => setActiveTool('none')}
                className="p-1 text-[#9CA3AF] hover:text-[#F3F4F6] rounded cursor-pointer"
                title="Fechar painel (retoma captura de teclado na tela)"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Apps, System Shortcuts & Power Drawer */}
            {activeTool === 'apps' && (
              <div className="p-4 space-y-5 overflow-y-auto text-xs">
                <div>
                  <p className="font-semibold text-[#D1D5DB] mb-2">Abrir na Tela Remota</p>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => launchApp('browser')}
                      className="flex items-center gap-2 px-3 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
                    >
                      <Globe className="w-4 h-4 text-[#10B981]" />
                      <span>Navegador</span>
                    </button>
                    <button
                      onClick={() => launchApp('explorer')}
                      className="flex items-center gap-2 px-3 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
                    >
                      <Folder className="w-4 h-4 text-[#10B981]" />
                      <span>Explorador</span>
                    </button>
                    <button
                      onClick={() => launchApp('terminal')}
                      className="flex items-center gap-2 px-3 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
                    >
                      <Terminal className="w-4 h-4 text-[#10B981]" />
                      <span>PowerShell / CMD</span>
                    </button>
                    <button
                      onClick={() => launchApp('taskmgr')}
                      className="flex items-center gap-2 px-3 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
                    >
                      <Activity className="w-4 h-4 text-[#10B981]" />
                      <span>Ger. Tarefas</span>
                    </button>
                    <button
                      onClick={() => launchApp('settings')}
                      className="flex items-center gap-2 px-3 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer col-span-2"
                    >
                      <Settings className="w-4 h-4 text-[#10B981]" />
                      <span>Configurações do Windows</span>
                    </button>
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!customAppCmd.trim()) return;
                      launchApp('custom', customAppCmd.trim());
                      setCustomAppCmd('');
                    }}
                    className="mt-2.5 flex gap-2"
                  >
                    <input
                      type="text"
                      value={customAppCmd}
                      onChange={(e) => setCustomAppCmd(e.target.value)}
                      placeholder="Abrir programa ou URL (ex: calc.exe, https://...)"
                      className="flex-1 px-2.5 py-1.5 bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
                    />
                    <button
                      type="submit"
                      className="px-3 py-1.5 bg-[#10B981] hover:bg-[#34D399] text-[#05130D] font-bold rounded-lg cursor-pointer"
                    >
                      Abrir
                    </button>
                  </form>
                </div>

                <div>
                  <p className="font-semibold text-[#D1D5DB] mb-2">Atalhos de Teclado do Sistema</p>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      { label: 'Tecla Win (Iniciar)', combo: 'win_key' as const },
                      { label: 'Win + D (Desktop)', combo: 'win_d' as const },
                      { label: 'Win + E (Arquivos)', combo: 'win_e' as const },
                      { label: 'Win + R (Executar)', combo: 'win_r' as const },
                      { label: 'Alt + Tab (Janelas)', combo: 'alt_tab' as const },
                      { label: 'Alt + F4 (Fechar)', combo: 'alt_f4' as const },
                      { label: 'Ctrl + Shift + Esc', combo: 'task_mgr' as const },
                      { label: 'Ctrl + Alt + Del', combo: 'ctrl_alt_del' as const },
                      { label: 'Trocar Usuário', combo: 'switch_user' as const },
                      { label: 'Bloquear Tela (Win+L)', combo: 'win_l' as const },
                    ].map((s) => (
                      <button
                        key={s.combo}
                        onClick={() => sendCombo(s.combo)}
                        className="px-2.5 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB] rounded-lg text-left font-mono cursor-pointer"
                      >
                        {s.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="border-t border-[#222733] pt-4">
                  <p className="font-semibold text-[#D1D5DB] mb-2">Controle de Energia da Estação</p>
                  {pendingPowerAction ? (
                    <div className="p-3 bg-[#2A1215] border border-[#7F1D1D] rounded-lg space-y-2">
                      <p className="text-[#FCA5A5] font-medium">
                        {pendingPowerAction === 'reboot_os'
                          ? 'Confirmar reinicialização imediata do computador remoto?'
                          : 'Confirmar desligamento imediato do computador remoto?'}
                      </p>
                      <div className="flex gap-2">
                        <button
                          onClick={() => {
                            onPowerAction(pendingPowerAction);
                            setPendingPowerAction(null);
                          }}
                          className="px-3 py-1.5 bg-[#DC2626] text-white font-semibold rounded cursor-pointer"
                        >
                          Confirmar
                        </button>
                        <button
                          onClick={() => setPendingPowerAction(null)}
                          className="px-3 py-1.5 bg-[#1A1E27] text-[#D1D5DB] rounded cursor-pointer"
                        >
                          Cancelar
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={() => setPendingPowerAction('reboot_os')}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded-lg cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5 text-[#F59E0B]" />
                        <span>Reiniciar PC</span>
                      </button>
                      <button
                        onClick={() => setPendingPowerAction('shutdown_os')}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 bg-[#1A1E27] hover:bg-[#2A1215] border border-[#2D3342] text-[#FCA5A5] rounded-lg cursor-pointer"
                      >
                        <Power className="w-3.5 h-3.5" />
                        <span>Desligar PC</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Remote File Manager Drawer */}
            {activeTool === 'files' && (
              <div className="flex-1 min-h-0 flex flex-col text-xs">
                <div className="p-3 border-b border-[#222733] space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(fsListResult?.drives || ['C:\\']).map((drv) => (
                      <button
                        key={drv}
                        onClick={() => onRequestFsList(drv)}
                        className="inline-flex items-center gap-1 px-2 py-1 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] font-mono rounded cursor-pointer"
                      >
                        <HardDrive className="w-3 h-3 text-[#10B981]" />
                        <span>{drv}</span>
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() =>
                        fsListResult?.parentPath && onRequestFsList(fsListResult.parentPath)
                      }
                      disabled={!fsListResult?.parentPath}
                      className="p-1.5 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] disabled:opacity-40 text-[#F3F4F6] rounded cursor-pointer"
                      title="Pasta anterior"
                    >
                      <ArrowUp className="w-3.5 h-3.5" />
                    </button>
                    <input
                      type="text"
                      readOnly
                      value={fsListResult?.currentPath || 'Carregando...'}
                      className="flex-1 px-2.5 py-1 bg-[#0C0E13] border border-[#222733] text-[#D1D5DB] font-mono rounded truncate"
                    />
                    <button
                      onClick={() => onRequestFsList(fsListResult?.currentPath)}
                      className="p-1.5 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded cursor-pointer"
                      title="Atualizar"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => uploadInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#10B981] hover:bg-[#34D399] text-[#05130D] font-bold rounded cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Enviar Arquivo</span>
                    </button>
                    <input
                      ref={uploadInputRef}
                      type="file"
                      className="hidden"
                      onChange={handleUploadFileChange}
                    />
                    <button
                      onClick={() => setShowNewFolder((v) => !v)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#D1D5DB] rounded cursor-pointer"
                    >
                      <FolderPlus className="w-3.5 h-3.5" />
                      <span>Nova Pasta</span>
                    </button>
                  </div>

                  {showNewFolder && (
                    <form onSubmit={handleCreateFolderSubmit} className="flex gap-1.5 pt-1">
                      <input
                        type="text"
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        placeholder="Nome da pasta..."
                        className="flex-1 px-2.5 py-1 bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] rounded"
                      />
                      <button
                        type="submit"
                        className="px-2.5 py-1 bg-[#10B981] text-[#05130D] font-bold rounded cursor-pointer"
                      >
                        Criar
                      </button>
                    </form>
                  )}

                  {(fsListResult?.error || fsStatusMsg) && (
                    <p className="text-[11px] text-[#34D399]">{fsListResult?.error || fsStatusMsg}</p>
                  )}
                </div>

                <div className="flex-1 overflow-y-auto divide-y divide-[#1E232E]">
                  {(fsListResult?.entries || []).map((entry: RemoteFileEntry) => (
                    <div
                      key={entry.path}
                      className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-[#191D26]"
                    >
                      <button
                        onClick={() =>
                          entry.isDirectory
                            ? onRequestFsList(entry.path)
                            : onRequestFsDownload(entry.path)
                        }
                        className="flex items-center gap-2 min-w-0 text-left cursor-pointer flex-1"
                      >
                        {entry.isDirectory ? (
                          <Folder className="w-4 h-4 text-[#F59E0B] shrink-0" />
                        ) : (
                          <span className="w-4 h-4 text-center font-mono text-[#9CA3AF] shrink-0">
                            ·
                          </span>
                        )}
                        <div className="min-w-0">
                          <p className="text-[#F3F4F6] truncate">{entry.name}</p>
                          {!entry.isDirectory && (
                            <p className="text-[11px] text-[#6B7280] font-mono">
                              {formatBytes(entry.size)}
                            </p>
                          )}
                        </div>
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        {!entry.isDirectory && (
                          <button
                            onClick={() => onRequestFsDownload(entry.path)}
                            className="p-1 text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer"
                            title="Baixar para seu computador"
                          >
                            <Download className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          onClick={() => onRequestFsOpen(entry.path)}
                          className="p-1 text-[#9CA3AF] hover:text-[#F3F4F6] cursor-pointer"
                          title="Abrir na estação remota"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </button>
                        {pendingDeletePath === entry.path ? (
                          <button
                            onClick={() => {
                              onRequestFsDelete(entry.path);
                              setPendingDeletePath(null);
                            }}
                            className="px-1.5 py-0.5 bg-[#DC2626] text-white rounded text-[10px] font-semibold cursor-pointer"
                          >
                            Confirmar
                          </button>
                        ) : (
                          <button
                            onClick={() => setPendingDeletePath(entry.path)}
                            className="p-1 text-[#9CA3AF] hover:text-[#FCA5A5] cursor-pointer"
                            title="Excluir"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                  {fsListResult && fsListResult.entries.length === 0 && (
                    <div className="p-6 text-center text-[#6B7280]">Pasta vazia.</div>
                  )}
                </div>
              </div>
            )}

            {/* Remote Terminal Drawer */}
            {activeTool === 'terminal' && (
              <div className="flex-1 min-h-0 flex flex-col text-xs">
                <div className="flex-1 overflow-y-auto p-3 bg-[#090B0E] font-mono space-y-3 select-text">
                  {terminalResults.length === 0 && (
                    <p className="text-[#6B7280]">
                      Digite qualquer comando PowerShell/CMD/Shell para executar silenciosamente na estação {machine.hostname}.
                    </p>
                  )}
                  {terminalResults.map((res) => (
                    <div key={res.requestId} className="space-y-1">
                      <p className="text-[#34D399] font-semibold">
                        {res.cwd}&gt; {res.command}
                      </p>
                      {res.stdout && (
                        <pre className="text-[#D1D5DB] whitespace-pre-wrap break-words">
                          {res.stdout}
                        </pre>
                      )}
                      {res.stderr && (
                        <pre className="text-[#FCA5A5] whitespace-pre-wrap break-words">
                          {res.stderr}
                        </pre>
                      )}
                    </div>
                  ))}
                  <div ref={terminalEndRef} />
                </div>

                <form
                  onSubmit={handleExecSubmit}
                  className="p-3 border-t border-[#222733] flex gap-2 bg-[#111319]"
                >
                  <input
                    type="text"
                    value={cmdDraft}
                    onChange={(e) => setCmdDraft(e.target.value)}
                    placeholder="Comando (ex: ipconfig, tasklist, dir, gpupdate)..."
                    className="flex-1 px-2.5 py-1.5 font-mono bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
                  />
                  <button
                    type="submit"
                    className="px-3 py-1.5 bg-[#10B981] hover:bg-[#34D399] text-[#05130D] font-bold rounded-lg cursor-pointer"
                  >
                    Executar
                  </button>
                </form>
              </div>
            )}

            {/* Process Manager Drawer */}
            {activeTool === 'processes' && (
              <div className="flex-1 min-h-0 flex flex-col text-xs">
                <div className="p-3 border-b border-[#222733] flex items-center justify-between">
                  <span className="text-[#9CA3AF]">
                    {(processListResult?.processes || []).length} processos ativos
                  </span>
                  <button
                    onClick={onRequestProcesses}
                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Atualizar</span>
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto divide-y divide-[#1E232E]">
                  {(processListResult?.processes || []).map((proc: RemoteProcessEntry) => (
                    <div
                      key={proc.pid}
                      className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-[#191D26]"
                    >
                      <div className="min-w-0">
                        <p className="font-mono font-semibold text-[#F3F4F6] truncate">
                          {proc.name}{' '}
                          <span className="text-[#6B7280] font-normal">PID {proc.pid}</span>
                        </p>
                        {proc.title && (
                          <p className="text-[11px] text-[#9CA3AF] truncate">{proc.title}</p>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono text-[#9CA3AF]">{proc.memoryMb} MB</span>
                        <button
                          onClick={() => onKillProcess(proc.pid)}
                          className="px-2 py-1 bg-[#2A1215] hover:bg-[#DC2626] text-[#FCA5A5] hover:text-white rounded text-[11px] font-semibold cursor-pointer"
                        >
                          Encerrar
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Bidirectional Clipboard Drawer */}
            {activeTool === 'clipboard' && (
              <div className="p-4 space-y-4 text-xs">
                <form onSubmit={handleSendClipboard} className="space-y-2">
                  <label className="block font-semibold text-[#D1D5DB]">
                    Enviar texto para a área de transferência remota
                  </label>
                  <textarea
                    rows={3}
                    value={clipboardDraft}
                    onChange={(e) => setClipboardDraft(e.target.value)}
                    placeholder="Cole ou digite texto, senhas ou links..."
                    className="w-full px-3 py-2 bg-[#0C0E13] border border-[#2D3342] text-[#F3F4F6] placeholder:text-[#6B7280] rounded-lg focus:outline-none focus:border-[#10B981]"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 px-3 py-2 bg-[#10B981] hover:bg-[#34D399] text-[#05130D] font-bold rounded-lg cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>Enviar para Estação</span>
                  </button>
                </form>

                <div className="border-t border-[#222733] pt-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-[#D1D5DB]">
                      Ler texto copiado na estação remota
                    </span>
                    <button
                      onClick={() => onSendInput({ type: 'clipboard_get' })}
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded cursor-pointer"
                    >
                      <RefreshCw className="w-3 h-3" />
                      <span>Puxar Agora</span>
                    </button>
                  </div>
                  <div className="p-2.5 bg-[#0C0E13] border border-[#222733] rounded-lg font-mono text-[#D1D5DB] break-all min-h-[54px]">
                    {remoteClipboard || 'Clique em "Puxar Agora" para ler o Ctrl+C da máquina remota.'}
                  </div>
                  {remoteClipboard && (
                    <button
                      onClick={() => void navigator.clipboard.writeText(remoteClipboard)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-[#1A1E27] hover:bg-[#232836] border border-[#2D3342] text-[#F3F4F6] rounded cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copiar para meu PC</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </div>
  );
};
