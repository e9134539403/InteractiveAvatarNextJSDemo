import { expect, test } from "@playwright/test";

type DiagnosticsSnapshot = {
  reconnectStatus?: {
    phase?: string;
    attempt?: number;
    nextRetryAt?: number | null;
    reason?: string;
  };
  watchdog?: {
    lastStreamReadyAt?: number;
    lastVideoFrameAt?: number;
    lastTriggerAt?: number;
    lastReason?: string;
  };
  connectionQuality?: string;
  sessionState?: string;
};

type RecordedEvent = {
  type: string;
  detail: unknown;
  timestamp: number;
};

const RUN_DURATION_MS = Number(
  process.env.AVATAR_LONGRUN_MS ?? 2 * 60 * 60 * 1000,
);
const CHECK_INTERVAL_MS = Number(process.env.AVATAR_LONGRUN_CHECK_MS ?? 15000);

const MAX_FRAME_STALL_MS = Number(
  process.env.AVATAR_LONGRUN_MAX_FRAME_STALL ?? 60000,
);

const diagnosticsExtractor = () =>
  (window as any).__avatarDiagnostics as DiagnosticsSnapshot | undefined;

const watchEventsScript = () => {
  const recorder = (window as any).reportAvatarEvent;

  window.addEventListener("avatar-connection-alert", (event) => {
    recorder?.({
      type: "connection-alert",
      detail: (event as CustomEvent).detail,
      timestamp: Date.now(),
    });
  });
};

test.describe("interactive avatar", () => {
  test("sustains 2h streaming session", async ({ page }) => {
    test.setTimeout(RUN_DURATION_MS + 120000);

    const events: RecordedEvent[] = [];

    await page.exposeFunction("reportAvatarEvent", (payload: RecordedEvent) => {
      events.push(payload);
    });
    await page.addInitScript(watchEventsScript);

    await page.goto("/");

    await page.getByRole("button", { name: "Start Voice Chat" }).click();

    const runStartedAt = Date.now();

    while (Date.now() - runStartedAt < RUN_DURATION_MS) {
      await page.waitForTimeout(CHECK_INTERVAL_MS);
      const diagnostics = await page.evaluate(diagnosticsExtractor);

      expect(diagnostics, "diagnostics exposed for monitoring").toBeTruthy();
      expect(
        diagnostics?.sessionState,
        "session should remain active during long run",
      ).not.toBe("inactive");

      const lastFrameTs = diagnostics?.watchdog?.lastVideoFrameAt ?? 0;

      if (lastFrameTs > 0) {
        const frameStall = Date.now() - lastFrameTs;

        expect(
          frameStall,
          "frame cadence should not stall for more than 60s",
        ).toBeLessThan(MAX_FRAME_STALL_MS);
      }

      if (diagnostics?.reconnectStatus?.phase === "hard-reset") {
        expect(
          diagnostics.reconnectStatus.attempt ?? 0,
          "hard reset attempts should remain bounded",
        ).toBeLessThanOrEqual(6);
      }
    }

    await page.getByRole("button", { name: "Interrupt" }).click();
    await page.waitForTimeout(2000);

    console.log(
      JSON.stringify(
        {
          runDurationMs: Date.now() - runStartedAt,
          events,
        },
        null,
        2,
      ),
    );
  });
});
