import { ToggleGroup, ToggleGroupItem } from "@radix-ui/react-toggle-group";
import { ConnectionQuality } from "@heygen/streaming-avatar";
import React from "react";

import { useVoiceChat } from "../logic/useVoiceChat";
import { Button } from "../Button";
import { useInterrupt } from "../logic/useInterrupt";
import {
  StreamingAvatarSessionState,
  useStreamingAvatarContext,
} from "../logic/context";

import { AudioInput } from "./AudioInput";
import { TextInput } from "./TextInput";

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

type AvatarControlsProps = {
  reconnectStatus: ReconnectStatus;
  watchdogStats: WatchdogStats;
};

const qualityTone: Record<string, string> = {
  [ConnectionQuality.GOOD]: "text-emerald-400",
  [ConnectionQuality.BAD]: "text-amber-400",
  POOR: "text-amber-400",
  LOST: "text-red-500",
  [ConnectionQuality.UNKNOWN]: "text-zinc-400",
};

const phaseLabel: Record<ReconnectPhase, string> = {
  idle: "Stable",
  grace: "Grace window",
  "hard-reset": "Restarting",
  watchdog: "Watchdog reset",
};

const formatCountdown = (ms: number | null) => {
  if (ms == null) return null;
  const seconds = Math.max(0, Math.ceil(ms / 1000));

  return `${seconds}s`;
};

const since = (timestamp: number) => {
  if (!timestamp) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));

  return `${seconds}s ago`;
};

export const AvatarControls: React.FC<AvatarControlsProps> = ({
  reconnectStatus,
  watchdogStats,
}) => {
  const {
    isVoiceChatLoading,
    isVoiceChatActive,
    startVoiceChat,
    stopVoiceChat,
  } = useVoiceChat();
  const { interrupt } = useInterrupt();
  const { connectionQuality, sessionState } = useStreamingAvatarContext();
  const [remainingMs, setRemainingMs] = React.useState<number | null>(
    reconnectStatus.nextRetryAt
      ? Math.max(0, reconnectStatus.nextRetryAt - Date.now())
      : null,
  );

  React.useEffect(() => {
    if (!reconnectStatus.nextRetryAt) {
      setRemainingMs(null);

      return;
    }
    const update = () => {
      setRemainingMs(Math.max(0, reconnectStatus.nextRetryAt! - Date.now()));
    };

    update();
    const id = window.setInterval(update, 500);

    return () => window.clearInterval(id);
  }, [reconnectStatus.nextRetryAt]);

  const qualityKey = String(connectionQuality ?? ConnectionQuality.UNKNOWN);
  const qualityClass = qualityTone[qualityKey] ?? "text-zinc-400";
  const connectionLabel =
    qualityKey.charAt(0) + qualityKey.slice(1).toLowerCase();

  const reconnectMessage =
    reconnectStatus.phase === "idle"
      ? "Link stable"
      : `${phaseLabel[reconnectStatus.phase]} · attempt ${
          reconnectStatus.attempt
        }${reconnectStatus.reason ? ` · ${reconnectStatus.reason}` : ""}`;

  const countdownLabel = formatCountdown(remainingMs);
  const isRecovering = reconnectStatus.phase !== "idle";

  return (
    <div className="flex flex-col gap-3 relative w-full items-center">
      <div className="w-full flex flex-col gap-2 bg-zinc-800/80 rounded-lg p-3 text-xs text-zinc-300">
        <div className="flex justify-between gap-4">
          <span className="uppercase tracking-wide text-[11px] text-zinc-400">
            Connection
          </span>
          <span className={`font-semibold ${qualityClass}`}>
            {connectionLabel}
          </span>
        </div>
        <div className="flex justify-between gap-4 text-zinc-400">
          <span>Status</span>
          <span className="text-zinc-200">{reconnectMessage}</span>
        </div>
        {isRecovering && (
          <div className="flex justify-between gap-4 text-zinc-400">
            <span>Next retry</span>
            <span className="text-zinc-200">
              {countdownLabel ?? "executing"}
            </span>
          </div>
        )}
        <div className="flex justify-between gap-4 text-zinc-400">
          <span>Last stream ready</span>
          <span className="text-zinc-200">
            {since(watchdogStats.lastStreamReadyAt)}
          </span>
        </div>
        <div className="flex justify-between gap-4 text-zinc-400">
          <span>Last video frame</span>
          <span className="text-zinc-200">
            {since(watchdogStats.lastVideoFrameAt)}
          </span>
        </div>
        {watchdogStats.lastTriggerAt > 0 && (
          <div className="flex justify-between gap-4 text-amber-300">
            <span>Last watchdog</span>
            <span>
              {since(watchdogStats.lastTriggerAt)}
              {watchdogStats.lastReason ? ` · ${watchdogStats.lastReason}` : ""}
            </span>
          </div>
        )}
        <div className="flex justify-between gap-4 text-zinc-500 text-[11px]">
          <span>Session</span>
          <span className="uppercase text-zinc-300">
            {sessionState === StreamingAvatarSessionState.CONNECTED
              ? "CONNECTED"
              : sessionState === StreamingAvatarSessionState.CONNECTING
                ? "CONNECTING"
                : "INACTIVE"}
          </span>
        </div>
      </div>
      <ToggleGroup
        className={`bg-zinc-700 rounded-lg p-1 ${isVoiceChatLoading ? "opacity-50" : ""}`}
        disabled={isVoiceChatLoading}
        type="single"
        value={isVoiceChatActive || isVoiceChatLoading ? "voice" : "text"}
        onValueChange={(value) => {
          if (value === "voice" && !isVoiceChatActive && !isVoiceChatLoading) {
            void startVoiceChat();
          } else if (
            value === "text" &&
            isVoiceChatActive &&
            !isVoiceChatLoading
          ) {
            void stopVoiceChat();
          }
        }}
      >
        <ToggleGroupItem
          className="data-[state=on]:bg-zinc-800 rounded-lg p-2 text-sm w-[90px] text-center"
          value="voice"
        >
          Voice Chat
        </ToggleGroupItem>
        <ToggleGroupItem
          className="data-[state=on]:bg-zinc-800 rounded-lg p-2 text-sm w-[90px] text-center"
          value="text"
        >
          Text Chat
        </ToggleGroupItem>
      </ToggleGroup>
      {isVoiceChatActive || isVoiceChatLoading ? <AudioInput /> : <TextInput />}
      <div className="absolute top-[-70px] right-3">
        <Button className="!bg-zinc-700 !text-white" onClick={interrupt}>
          Interrupt
        </Button>
      </div>
    </div>
  );
};
