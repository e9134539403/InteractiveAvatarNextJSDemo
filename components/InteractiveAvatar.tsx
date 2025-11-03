import {
  AvatarQuality,
  StreamingEvents,
  VoiceChatTransport,
  VoiceEmotion,
  StartAvatarRequest,
  STTProvider,
  ElevenLabsModel,
} from "@heygen/streaming-avatar";
import { useEffect, useRef, useState } from "react";
import { useMemoizedFn, useUnmount } from "ahooks";

import { Button } from "./Button";
import { AvatarConfig } from "./AvatarConfig";
import { AvatarVideo } from "./AvatarSession/AvatarVideo";
import { useStreamingAvatarSession } from "./logic/useStreamingAvatarSession";
import { AvatarControls } from "./AvatarSession/AvatarControls";
import { useVoiceChat } from "./logic/useVoiceChat";
import { StreamingAvatarProvider, StreamingAvatarSessionState } from "./logic";
import { LoadingIcon } from "./Icons";
import { MessageHistory } from "./AvatarSession/MessageHistory";

import { AVATARS } from "@/app/lib/constants";

const DEFAULT_CONFIG: StartAvatarRequest = {
  quality: AvatarQuality.Low,
  avatarName: AVATARS[0].avatar_id,
  knowledgeId: undefined,
  voice: {
    rate: 1.5,
    emotion: VoiceEmotion.EXCITED,
    model: ElevenLabsModel.eleven_flash_v2_5,
  },
  language: "en",
  voiceChatTransport: VoiceChatTransport.WEBSOCKET,
  sttSettings: {
    provider: STTProvider.DEEPGRAM,
  },
};

type ReconnectPhase = "idle" | "grace" | "hard-reset" | "watchdog";

type ReconnectStatus = {
  phase: ReconnectPhase;
  attempt: number;
  nextRetryAt: number | null;
  reason?: string;
};

type WatchdogStats = {
  lastStreamReadyAt: number;
  lastVideoFrameAt: number;
  lastTriggerAt: number;
  lastReason?: string;
};

const WATCHDOG_THRESHOLD_MS = 15000;
const WATCHDOG_POLL_MS = 3000;

function InteractiveAvatar() {
  const {
    initAvatar,
    startAvatar,
    stopAvatar,
    sessionState,
    stream,
    connectionQuality,
  } = useStreamingAvatarSession();
  const { startVoiceChat, stopVoiceChat, isVoiceChannelOpen } = useVoiceChat();

  const [config, setConfig] = useState<StartAvatarRequest>(DEFAULT_CONFIG);
  const [reconnectStatus, setReconnectStatus] = useState<ReconnectStatus>({
    phase: "idle",
    attempt: 0,
    nextRetryAt: null,
  });
  const [watchdogStats, setWatchdogStats] = useState<WatchdogStats>({
    lastStreamReadyAt: 0,
    lastVideoFrameAt: 0,
    lastTriggerAt: 0,
  });

  // ---- refs / state for robust reconnects ----
  const mediaStream = useRef<HTMLVideoElement>(null);
  const avatarRef = useRef<any>(null);
  const keepAliveIntervalRef = useRef<number | null>(null);
  const isVoiceChatRef = useRef<boolean>(false);
  const watchdogRef = useRef<{
    lastStreamReadyAt: number;
    lastVideoFrameAt: number;
    intervalId: number | null;
  }>({ lastStreamReadyAt: 0, lastVideoFrameAt: 0, intervalId: null });

  // актуальный config вне замыканий
  const configRef = useRef<StartAvatarRequest>(DEFAULT_CONFIG);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  // реконнекты/грейс-окна
  const reconnectRef = useRef<{
    attempts: number;
    timer: number | undefined;
    graceTimer: number | undefined;
  }>({ attempts: 0, timer: undefined, graceTimer: undefined });

  // single-flight замки
  const startInFlight = useRef(false);
  const stopInFlight = useRef(false);
  const resetInFlight = useRef(false);

  // пауза/возобновление голосового пайплайна
  const voicePausedRef = useRef(false);
  const voiceStartInFlight = useRef(false);

  // «здоровая» сессия
  const isHealthy = useMemoizedFn(
    () => sessionState === StreamingAvatarSessionState.CONNECTED,
  );

  async function fetchAccessToken() {
    try {
      const response = await fetch("/api/get-access-token", { method: "POST" });
      const token = await response.text();

      console.log("Access Token:", token);

      return token;
    } catch (error) {
      console.error("Error fetching access token:", error);
      throw error;
    }
  }

  // Пауза голоса на время разрыва (чтобы не слать в закрытый сокет)
  const pauseVoicePump = useMemoizedFn(async () => {
    if (voicePausedRef.current) return;
    voicePausedRef.current = true;
    if (!isVoiceChatRef.current) return;
    try {
      const stopped = await stopVoiceChat();

      if (!stopped) {
        console.warn("Voice chat pause requested but channel still open");
      }
    } catch (error) {
      console.error("Failed to pause voice chat pipeline", error);
    }
  });

  // Возобновить голос после восстановления
  const maybeResumeVoice = useMemoizedFn(async () => {
    if (!isHealthy() || !isVoiceChatRef.current) return;
    if (voiceStartInFlight.current) return;
    if (!voicePausedRef.current && isVoiceChannelOpen()) return;
    voiceStartInFlight.current = true;
    try {
      const resumed = await startVoiceChat();

      if (resumed) {
        voicePausedRef.current = false;
        console.info("🟢 voice resumed");
      } else {
        console.warn("Voice resume attempt failed: transport closed");
      }
    } catch (e) {
      console.warn("resume voice failed", e);
    } finally {
      voiceStartInFlight.current = false;
    }
  });

  // Отмена всех запланированных жёстких рестартов
  const cancelPendingHardReset = useMemoizedFn(() => {
    if (reconnectRef.current.timer) {
      clearTimeout(reconnectRef.current.timer);
      reconnectRef.current.timer = undefined;
    }
    if (reconnectRef.current.graceTimer) {
      clearTimeout(reconnectRef.current.graceTimer);
      reconnectRef.current.graceTimer = undefined;
    }
    reconnectRef.current.attempts = 0;
    setReconnectStatus({ phase: "idle", attempt: 0, nextRetryAt: null });
    console.info("🟦 Reconnect succeeded → cancel pending hard reset");
  });

  // Безопасные start/stop с замками
  const safeStop = useMemoizedFn(async () => {
    if (stopInFlight.current) return;
    stopInFlight.current = true;
    try {
      if (sessionState === StreamingAvatarSessionState.CONNECTED) {
        await stopAvatar().catch(() => {}); // 401/ошибки глушим
      }
    } finally {
      stopInFlight.current = false;
    }
  });

  const safeStart = useMemoizedFn(async (cfg: StartAvatarRequest) => {
    if (startInFlight.current) return;
    startInFlight.current = true;
    try {
      await startAvatar(cfg);
    } finally {
      startInFlight.current = false;
    }
  });

  // HARD reset как запасной вариант с бэкоффом
  const hardResetWithBackoff = useMemoizedFn(async (reason: string) => {
    if (resetInFlight.current || reconnectRef.current.timer) return;
    resetInFlight.current = true;

    const attempt = reconnectRef.current.attempts;
    const delay =
      Math.min(20000, 1000 * Math.pow(2, attempt)) +
      Math.floor(Math.random() * 500);

    const phase: ReconnectPhase = reason.toLowerCase().includes("watchdog")
      ? "watchdog"
      : "hard-reset";
    const nextRetryAt = Date.now() + delay;

    setReconnectStatus({
      phase,
      attempt: attempt + 1,
      nextRetryAt,
      reason,
    });

    reconnectRef.current.attempts = attempt + 1;

    reconnectRef.current.timer = window.setTimeout(async () => {
      reconnectRef.current.timer = undefined;
      let shouldRetry = false;

      try {
        setReconnectStatus({
          phase,
          attempt: attempt + 1,
          nextRetryAt: null,
          reason,
        });
        console.warn(`🔁 HARD reset: ${reason}, attempt=${attempt}`);
        await safeStop();
        await new Promise((r) => setTimeout(r, 1200)); // закрыться серверу

        const token = await fetchAccessToken();
        const newAvatar = initAvatar(token);

        avatarRef.current = newAvatar;

        setupAvatarEventHandlers(newAvatar);

        const cfg: StartAvatarRequest = {
          ...configRef.current,
          activityIdleTimeout: 120, // максимум 1 час
        };

        await safeStart(cfg);

        await maybeResumeVoice();
        reconnectRef.current.attempts = 0;
        console.info("✅ HARD reset done");
        setReconnectStatus({
          phase: "idle",
          attempt: 0,
          nextRetryAt: null,
        });
      } catch (e) {
        console.error("hard reset failed, will retry", e);
        setReconnectStatus({
          phase: "hard-reset",
          attempt: reconnectRef.current.attempts,
          nextRetryAt: null,
          reason: "retry after fail",
        });
        shouldRetry = true;
      } finally {
        resetInFlight.current = false;
        if (shouldRetry) {
          hardResetWithBackoff("retry after fail");
        }
      }
    }, delay);
  });

  // Навешивание обработчиков на avatar
  const setupAvatarEventHandlers = useMemoizedFn((avatar: any) => {
    if (!avatar) return;

    avatar.on(StreamingEvents.AVATAR_START_TALKING, (e: any) => {
      console.log("Avatar started talking", e);
    });
    avatar.on(StreamingEvents.AVATAR_STOP_TALKING, (e: any) => {
      console.log("Avatar stopped talking", e);
    });

    avatar.on(StreamingEvents.STREAM_READY, (event: any) => {
      console.log(">>>>> Stream ready:", event.detail);
      const now = Date.now();

      watchdogRef.current.lastStreamReadyAt = now;
      setWatchdogStats((prev) => ({
        ...prev,
        lastStreamReadyAt: now,
      }));
      cancelPendingHardReset();
      maybeResumeVoice();
    });

    avatar.on(StreamingEvents.USER_START, (event: any) => {
      console.log(">>>>> User started talking:", event);
    });
    avatar.on(StreamingEvents.USER_STOP, (event: any) => {
      console.log(">>>>> User stopped talking:", event);
    });
    avatar.on(StreamingEvents.USER_END_MESSAGE, (event: any) => {
      console.log(">>>>> User end message:", event);
    });
    avatar.on(StreamingEvents.USER_TALKING_MESSAGE, (event: any) => {
      console.log(">>>>> User talking message:", event);
    });
    avatar.on(StreamingEvents.AVATAR_TALKING_MESSAGE, (event: any) => {
      console.log(">>>>> Avatar talking message:", event);
    });
    avatar.on(StreamingEvents.AVATAR_END_MESSAGE, (event: any) => {
      console.log(">>>>> Avatar end message:", event);
    });

    // Короткое «грейс-окно»: даём LiveKit шанс авто-восстановиться
    avatar.on(StreamingEvents.STREAM_DISCONNECTED, async () => {
      console.warn(
        "⚠️ STREAM_DISCONNECTED → pause voice & grace window for auto-reconnect",
      );
      void pauseVoicePump();

      if (!reconnectRef.current.graceTimer) {
        const eta = Date.now() + 4000;

        setReconnectStatus({
          phase: "grace",
          attempt: reconnectRef.current.attempts,
          nextRetryAt: eta,
          reason: "waiting for auto-reconnect",
        });
        reconnectRef.current.graceTimer = window.setTimeout(() => {
          reconnectRef.current.graceTimer = undefined;
          hardResetWithBackoff("grace window elapsed");
        }, 4000);
      }
    });
  });

  const startSessionV2 = useMemoizedFn(async (isVoiceChat: boolean) => {
    try {
      isVoiceChatRef.current = isVoiceChat;

      const newToken = await fetchAccessToken();
      const avatar = initAvatar(newToken);

      avatarRef.current = avatar;

      const now = Date.now();

      watchdogRef.current.lastStreamReadyAt = now;
      watchdogRef.current.lastVideoFrameAt = now;
      setWatchdogStats((prev) => ({
        ...prev,
        lastStreamReadyAt: now,
        lastVideoFrameAt: now,
      }));
      setReconnectStatus({
        phase: "idle",
        attempt: reconnectRef.current.attempts,
        nextRetryAt: null,
      });

      setupAvatarEventHandlers(avatar);

      const extendedConfig: StartAvatarRequest = {
        ...configRef.current,
        activityIdleTimeout: 3600, // 1 час максимум
      };

      await safeStart(extendedConfig);

      // keepAlive — только когда сессия «здоровая»
      if (keepAliveIntervalRef.current == null) {
        keepAliveIntervalRef.current = window.setInterval(() => {
          if (isHealthy() && avatarRef.current?.keepAlive) {
            avatarRef.current.keepAlive();
          }
        }, 300000); // 5 мин
      }

      if (isVoiceChat && isHealthy()) {
        const started = await startVoiceChat();

        voicePausedRef.current = !started;
        if (!started) {
          console.warn("Voice chat channel did not open after session start");
        }
      }
    } catch (error) {
      console.error("Error starting avatar session:", error);
    }
  });

  // При размонтировании — чистим всё
  useUnmount(() => {
    if (keepAliveIntervalRef.current != null) {
      clearInterval(keepAliveIntervalRef.current);
      keepAliveIntervalRef.current = null;
    }
    if (reconnectRef.current.timer) {
      clearTimeout(reconnectRef.current.timer);
      reconnectRef.current.timer = undefined;
    }
    if (reconnectRef.current.graceTimer) {
      clearTimeout(reconnectRef.current.graceTimer);
      reconnectRef.current.graceTimer = undefined;
    }
    if (watchdogRef.current.intervalId != null) {
      clearInterval(watchdogRef.current.intervalId);
      watchdogRef.current.intervalId = null;
    }
    reconnectRef.current.attempts = 0;
    avatarRef.current = null;
    stopAvatar();
  });

  // Подключаем видеопоток
  useEffect(() => {
    if (stream && mediaStream.current) {
      mediaStream.current.srcObject = stream as any;
      mediaStream.current.onloadedmetadata = () => {
        mediaStream.current!.play();
      };
      // если видео реально заиграло — отменяем запланированный рестарт
      mediaStream.current.onplaying = () => {
        const now = Date.now();

        watchdogRef.current.lastVideoFrameAt = now;
        setWatchdogStats((prev) => ({
          ...prev,
          lastVideoFrameAt: now,
        }));
        cancelPendingHardReset();
      };
    }
  }, [stream, cancelPendingHardReset]);

  useEffect(() => {
    const videoEl = mediaStream.current;

    if (!videoEl) return;

    const watchdogState = watchdogRef.current;
    const updateFrame = () => {
      const now = Date.now();

      watchdogState.lastVideoFrameAt = now;
      setWatchdogStats((prev) => ({
        ...prev,
        lastVideoFrameAt: now,
      }));
    };

    const onTimeUpdate = () => updateFrame();
    const onPlaying = () => updateFrame();

    videoEl.addEventListener("timeupdate", onTimeUpdate);
    videoEl.addEventListener("playing", onPlaying);

    if (watchdogState.intervalId != null) {
      clearInterval(watchdogState.intervalId);
    }
    watchdogState.intervalId = window.setInterval(() => {
      if (!videoEl.paused && !videoEl.ended) {
        updateFrame();
      }
    }, 1000);

    return () => {
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
      videoEl.removeEventListener("playing", onPlaying);
      if (watchdogState.intervalId != null) {
        clearInterval(watchdogState.intervalId);
        watchdogState.intervalId = null;
      }
    };
  }, [stream]);

  // Следим за удалённым видеотреком: «залип» → грейс и, если не ожил, hard-reset
  useEffect(() => {
    const videoEl = mediaStream.current;

    if (!videoEl || !stream) return;

    const tracks = (stream as MediaStream).getVideoTracks?.() || [];
    const track = tracks[0];

    const onTrackProblem = () => {
      console.warn(
        "🎞️ remote video track problem (mute/ended) → grace & maybe hard reset",
      );
      void pauseVoicePump();
      const eta = Date.now() + 3000;

      setReconnectStatus({
        phase: "grace",
        attempt: reconnectRef.current.attempts,
        nextRetryAt: eta,
        reason: "video track muted",
      });
      if (!reconnectRef.current.graceTimer) {
        reconnectRef.current.graceTimer = window.setTimeout(() => {
          reconnectRef.current.graceTimer = undefined;
          hardResetWithBackoff("remote video track stuck");
        }, 3000);
      }
    };

    track?.addEventListener?.("ended", onTrackProblem);
    track?.addEventListener?.("mute", onTrackProblem);

    const onPlaying = () => cancelPendingHardReset();

    videoEl.addEventListener("playing", onPlaying);

    return () => {
      track?.removeEventListener?.("ended", onTrackProblem);
      track?.removeEventListener?.("mute", onTrackProblem);
      videoEl.removeEventListener("playing", onPlaying);
    };
  }, [stream, cancelPendingHardReset, hardResetWithBackoff, pauseVoicePump]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (sessionState !== StreamingAvatarSessionState.CONNECTED) {
        return;
      }
      const lastEvent = Math.max(
        watchdogRef.current.lastStreamReadyAt,
        watchdogRef.current.lastVideoFrameAt,
      );

      if (!lastEvent) return;
      const delta = Date.now() - lastEvent;

      if (delta > WATCHDOG_THRESHOLD_MS) {
        console.error(
          `⏱️ Watchdog triggered after ${delta}ms without frames/ready`,
        );
        setWatchdogStats((prev) => ({
          ...prev,
          lastTriggerAt: Date.now(),
          lastReason: `stalled ${delta}ms`,
        }));
        hardResetWithBackoff("watchdog stalled stream");
      }
    }, WATCHDOG_POLL_MS);

    return () => {
      clearInterval(timer);
    };
  }, [sessionState, hardResetWithBackoff]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!(window as any).__avatarDiagnostics) {
      (window as any).__avatarDiagnostics = {};
    }

    return () => {
      if (typeof window !== "undefined") {
        delete (window as any).__avatarDiagnostics;
      }
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const diagnostics = (window as any).__avatarDiagnostics || {};

    diagnostics.reconnectStatus = reconnectStatus;
    diagnostics.watchdog = watchdogStats;
    diagnostics.connectionQuality = connectionQuality;
    diagnostics.sessionState = sessionState;
    (window as any).__avatarDiagnostics = diagnostics;
  }, [reconnectStatus, watchdogStats, connectionQuality, sessionState]);

  return (
    <div className="w-full flex flex-col gap-4">
      <div className="flex flex-col rounded-xl bg-zinc-900 overflow-hidden">
        <div className="relative w-full aspect-video overflow-hidden flex flex-col items-center justify-center">
          {sessionState !== StreamingAvatarSessionState.INACTIVE ? (
            <AvatarVideo ref={mediaStream} />
          ) : (
            <AvatarConfig config={config} onConfigChange={setConfig} />
          )}
        </div>
        <div className="flex flex-col gap-3 items-center justify-center p-4 border-t border-zinc-700 w-full">
          {sessionState === StreamingAvatarSessionState.CONNECTED ? (
            <AvatarControls
              reconnectStatus={reconnectStatus}
              watchdogStats={watchdogStats}
            />
          ) : sessionState === StreamingAvatarSessionState.INACTIVE ? (
            <div className="flex flex-row gap-4">
              <Button onClick={() => startSessionV2(true)}>
                Start Voice Chat
              </Button>
              <Button onClick={() => startSessionV2(false)}>
                Start Text Chat
              </Button>
            </div>
          ) : (
            <LoadingIcon />
          )}
        </div>
      </div>
      {sessionState === StreamingAvatarSessionState.CONNECTED && (
        <MessageHistory />
      )}
    </div>
  );
}

export default function InteractiveAvatarWrapper() {
  return (
    <StreamingAvatarProvider basePath={process.env.NEXT_PUBLIC_BASE_API_URL}>
      <InteractiveAvatar />
    </StreamingAvatarProvider>
  );
}
