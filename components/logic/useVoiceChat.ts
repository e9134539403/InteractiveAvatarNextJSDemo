import { useCallback } from "react";

import { useStreamingAvatarContext } from "./context";

export const useVoiceChat = () => {
  const {
    avatarRef,
    isMuted,
    setIsMuted,
    isVoiceChatActive,
    setIsVoiceChatActive,
    isVoiceChatLoading,
    setIsVoiceChatLoading,
  } = useStreamingAvatarContext();

  const isVoiceChannelOpen = useCallback(() => {
    const voiceChat: any =
      avatarRef.current && (avatarRef.current as any).voiceChat;

    return Boolean(voiceChat?.isVoiceChatting);
  }, [avatarRef]);

  const startVoiceChat = useCallback(
    async (isInputAudioMuted?: boolean) => {
      if (!avatarRef.current) return false;
      setIsVoiceChatLoading(true);
      try {
        await avatarRef.current.startVoiceChat({
          isInputAudioMuted,
        });
        const open = isVoiceChannelOpen();

        setIsVoiceChatActive(open);
        setIsMuted(!!isInputAudioMuted);
        if (!open) {
          console.warn("Voice chat start returned but transport not open");
        }

        return open;
      } catch (error) {
        console.error("Failed to start voice chat", error);
        setIsVoiceChatActive(false);

        return false;
      } finally {
        setIsVoiceChatLoading(false);
      }
    },
    [
      avatarRef,
      isVoiceChannelOpen,
      setIsMuted,
      setIsVoiceChatActive,
      setIsVoiceChatLoading,
    ],
  );

  const stopVoiceChat = useCallback(async () => {
    if (!avatarRef.current) return false;
    try {
      await avatarRef.current.closeVoiceChat();
    } catch (error) {
      console.warn("Failed to stop voice chat", error);
    }
    const open = isVoiceChannelOpen();

    setIsVoiceChatActive(open);
    if (!open) {
      setIsMuted(true);
    }

    return !open;
  }, [avatarRef, isVoiceChannelOpen, setIsMuted, setIsVoiceChatActive]);

  const muteInputAudio = useCallback(() => {
    if (!avatarRef.current) return;
    avatarRef.current?.muteInputAudio();
    setIsMuted(true);
  }, [avatarRef, setIsMuted]);

  const unmuteInputAudio = useCallback(() => {
    if (!avatarRef.current) return;
    avatarRef.current?.unmuteInputAudio();
    setIsMuted(false);
  }, [avatarRef, setIsMuted]);

  return {
    startVoiceChat,
    stopVoiceChat,
    muteInputAudio,
    unmuteInputAudio,
    isMuted,
    isVoiceChatActive,
    isVoiceChatLoading,
    isVoiceChannelOpen,
  };
};
