export type SnoozePreset = "15m" | "60m" | "tomorrow9am";

const CHIME_TONES: ReadonlyArray<{
  freqHz: number;
  offsetSec: number;
  durationSec: number;
}> = [
  { freqHz: 523.25, offsetSec: 0, durationSec: 0.22 },
  { freqHz: 783.99, offsetSec: 0.12, durationSec: 0.3 },
];

type AudioContextConstructor = typeof AudioContext;

function getAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Plays a gentle two-tone sine chime (~523Hz -> ~784Hz) via Web Audio API.
 * Never throws in SSR/Node or when AudioContext is blocked/unavailable.
 */
export function playReminderChime(): void {
  const Ctor = getAudioContextConstructor();
  if (!Ctor) return;

  try {
    const ctx = new Ctor();
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      void ctx.resume().catch(() => {});
    }

    const baseTime = ctx.currentTime ?? 0;
    CHIME_TONES.forEach((tone, index) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = baseTime + tone.offsetSec;
      const end = start + tone.durationSec;

      osc.type = "sine";
      osc.frequency.setValueAtTime(tone.freqHz, start);

      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.linearRampToValueAtTime(0.12, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);

      osc.connect(gain);
      gain.connect(ctx.destination);

      if (index === CHIME_TONES.length - 1) {
        osc.onended = () => {
          if (typeof ctx.close === "function") {
            void ctx.close().catch(() => {});
          }
        };
      }

      osc.start(start);
      osc.stop(end);
    });
  } catch {
    // Ignore blocked or unsupported AudioContext environments
  }
}

/**
 * Computes an ISO-8601 UTC timestamp for a snooze preset relative to `now`.
 * `"tomorrow9am"` always targets 09:00:00.000 in the user's local calendar day.
 */
export function computeSnoozeIso(
  preset: SnoozePreset,
  now: Date = new Date()
): string {
  if (preset === "15m") {
    return new Date(now.getTime() + 15 * 60_000).toISOString();
  }
  if (preset === "60m") {
    return new Date(now.getTime() + 60 * 60_000).toISOString();
  }
  const tomorrowNine = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    9,
    0,
    0,
    0
  );
  return tomorrowNine.toISOString();
}

/**
 * Formats a reminder fire timestamp relative to `now` in concise Vietnamese.
 */
export function formatReminderRelative(
  fireAtIso: string,
  now: Date = new Date()
): string {
  const fireMs = Date.parse(fireAtIso);
  if (Number.isNaN(fireMs)) return "";

  const overdueMs = now.getTime() - fireMs;
  if (overdueMs < 0) return "Sắp tới";
  if (overdueMs < 60_000) return "Đến giờ";

  const overdueMinutes = Math.floor(overdueMs / 60_000);
  if (overdueMinutes < 60) return `Quá ${overdueMinutes} phút`;

  const overdueHours = Math.floor(overdueMinutes / 60);
  if (overdueHours < 24) return `Quá ${overdueHours} giờ`;

  const overdueDays = Math.floor(overdueHours / 24);
  return `Quá ${overdueDays} ngày`;
}
