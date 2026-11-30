"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  IconWifiOff,
  IconBell,
  IconShieldLock,
} from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

interface FeedPreset {
  id: string;
  name: string;
  startUrl: string;
  allowedHosts: string[];
  builtin: boolean;
}

interface FeedStatus {
  enabled: boolean;
  effectiveEnabled: boolean;
  offlineBlocked: boolean;
  consentAccepted: boolean;
  activePresetId: string;
  activePreset: FeedPreset | null;
  inPrivateMode: boolean;
  presets: FeedPreset[];
}

interface AttentionReason {
  id: string;
  trigger: string;
  sessionId: string;
  workspaceId: string;
  workspaceName: string;
  summary: string;
}

interface AttentionState {
  state: "Off" | "Active" | "PausedAttention" | "PausedByUser" | "Suspended";
  suspendReason: string;
  reasons: AttentionReason[];
  wellbeing: {
    showTimer: boolean;
    reminderMinutes: number;
    dailyCapMinutes: number;
    todayActiveMinutes: number;
    capReached: boolean;
  };
}

function postFeedControl(payload: Record<string, unknown>) {
  try {
    (window as any).chrome?.webview?.postMessage(
      JSON.stringify({ type: "feedControl", ...payload })
    );
  } catch {
    // non-WebView2 dev mode
  }
}

export const FeedPaneTab: React.FC = () => {
  const [status, setStatus] = useState<FeedStatus | null>(null);
  const [attention, setAttention] = useState<AttentionState | null>(null);
  const [airspaceOccluded, setAirspaceOccluded] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      const [sRes, aRes] = await Promise.all([
        fetch("/v1/feed/status"),
        fetch("/v1/feed/attention"),
      ]);
      if (sRes.ok) setStatus(await sRes.json());
      if (aRes.ok) setAttention(await aRes.json());
    } catch {
      // daemon not attached
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onStatusChanged = () => void refresh();
    window.addEventListener("sanctum:feed-status-changed", onStatusChanged);
    const t = setInterval(() => void refresh(), 2500);
    return () => {
      clearInterval(t);
      window.removeEventListener("sanctum:feed-status-changed", onStatusChanged);
    };
  }, [refresh]);

  // Close native WebView2 feed control only when the FeedPaneTab actually unmounts
  useEffect(() => {
    return () => {
      postFeedControl({ action: "close" });
    };
  }, []);

  // Open/pause native WebView2 feed control with slot lifecycle
  useEffect(() => {
    if (status?.effectiveEnabled && attention?.state === "Active" && !airspaceOccluded) {
      const rect = slotRef.current?.getBoundingClientRect();
      postFeedControl({
        action: "open",
        url: status.activePreset?.startUrl || "https://www.instagram.com/",
        ...(rect && rect.width > 20 && rect.height > 20
          ? {
              x: rect.left,
              y: rect.top,
              width: rect.width,
              height: rect.height,
              winWidth: window.innerWidth,
              winHeight: window.innerHeight,
            }
          : {}),
      });
    } else if (status?.enabled && attention && attention.state !== "Active") {
      postFeedControl({ action: "pause" });
    }
  }, [status?.effectiveEnabled, status?.activePreset?.startUrl, attention?.state, airspaceOccluded, status?.enabled]);

  // Report DPI-scaled slot rectangle via ResizeObserver & window resize (rAF-coalesced & deduped)
  useEffect(() => {
    const el = slotRef.current;
    if (!el) return;
    let rafId = 0;
    let lastKey = "";
    const flushBounds = () => {
      rafId = 0;
      const rect = el.getBoundingClientRect();
      const winW = window.innerWidth;
      const winH = window.innerHeight;
      const key = `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${Math.round(rect.height)}:${winW}:${winH}`;
      if (key === lastKey) return;
      lastKey = key;
      postFeedControl({
        action: "bounds",
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        winWidth: winW,
        winHeight: winH,
      });
    };
    const scheduleSync = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(flushBounds);
    };
    flushBounds();
    const ro = new ResizeObserver(scheduleSync);
    ro.observe(el);
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("sanctum:dpi-changed", flushBounds);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("sanctum:dpi-changed", flushBounds);
    };
  }, [status?.enabled, status?.effectiveEnabled, attention?.state]);

  // Airspace handling: hide native feed HWND whenever any modal/dialog/popover opens (microtask-coalesced & deduped)
  useEffect(() => {
    let lastOccluded: boolean | null = null;
    let scheduled = false;
    const checkOverlays = () => {
      scheduled = false;
      const hasOverlay = Boolean(
        document.querySelector('[role="dialog"], [data-radix-popper-content-wrapper]')
      );
      if (hasOverlay === lastOccluded) return;
      lastOccluded = hasOverlay;
      setAirspaceOccluded(hasOverlay);
      postFeedControl({ action: "airspace", occluded: hasOverlay });
    };
    const scheduleCheck = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(checkOverlays);
    };
    const mo = new MutationObserver(scheduleCheck);
    mo.observe(document.body, { childList: true, subtree: true });
    checkOverlays();
    return () => mo.disconnect();
  }, []);

  // Optional local-only wellbeing aggregate minute ticker (only when Active & showTimer/cap enabled)
  useEffect(() => {
    if (attention?.state !== "Active") return;
    if (!attention.wellbeing.showTimer && attention.wellbeing.dailyCapMinutes <= 0) return;
    const t = setInterval(() => {
      fetch("/v1/feed/wellbeing/tick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deltaMinutes: 1 }),
      }).catch(() => {});
    }, 60000);
    return () => clearInterval(t);
  }, [attention?.state, attention?.wellbeing.showTimer, attention?.wellbeing.dailyCapMinutes]);

  const handleEnable = async () => {
    // Inside native Sanctum Desktop host: open native Windows trusted-channel confirmation dialog directly
    if (typeof window !== "undefined" && (window as any).chrome?.webview) {
      try {
        (window as any).chrome.webview.postMessage(
          JSON.stringify({
            type: "feedEnableConfirm",
            consentAccepted: true,
            inPrivateMode: false,
          })
        );
        return;
      } catch {
        // fall through
      }
    }
    try {
      const res = await fetch("/v1/feed/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ consentAccepted: true, inPrivateMode: false }),
      });
      if (res.status === 403) {
        toast.info("Trusted-channel confirmation required in desktop host or CLI to enable Doomscrolling.");
        return;
      }
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error || "Could not open Instagram.");
        return;
      }
      void refresh();
    } catch {
      toast.error("Failed to reach host.");
    }
  };

  const primaryReason = attention?.reasons?.[0] || null;

  // 1. Offline mode block
  if (status?.offlineBlocked) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-3" data-testid="feed-offline-notice">
        <div className="size-10 rounded-xl bg-amber-500/15 text-amber-400 flex items-center justify-center">
          <IconWifiOff size={20} />
        </div>
        <h3 className="text-sm font-semibold text-foreground">Feed Pane Blocked (Offline Mode)</h3>
        <p className="text-xs text-muted-foreground max-w-xs leading-relaxed">
          Global Offline mode is active. Disable Offline mode in Settings &rarr; Network activity to use the Feed Pane.
        </p>
      </div>
    );
  }

  // 2. Fluid floating Sanctum warning prompt (off by default)
  if (!status?.enabled) {
    return (
      <div
        className="relative flex-1 flex flex-col items-center justify-center p-6 overflow-hidden"
        data-testid="feed-consent-screen"
      >
        {/* Subtle ambient radial aura */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center"
        >
          <div className="size-64 rounded-full bg-primary/15 blur-3xl animate-sanctum-halo" />
        </div>

        <div className="relative z-10 w-full max-w-xs flex flex-col items-center text-center animate-sanctum-fluid-in">
          {/* Weightless floating Sanctum logo */}
          <div className="relative mb-5 animate-sanctum-float">
            <div
              aria-hidden="true"
              className="absolute -inset-2.5 rounded-3xl bg-primary/20 blur-xl animate-sanctum-halo"
            />
            <div className="relative size-16 rounded-2xl p-1 bg-card/80 border border-white/10 shadow-[0_18px_40px_-10px_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.14)] backdrop-blur-xl overflow-hidden">
              <img
                src="/logo.jpg"
                alt="Sanctum"
                className="size-full rounded-xl object-cover"
                onError={(e) => {
                  const target = e.currentTarget;
                  if (target.src.endsWith("/logo.jpg")) {
                    target.src = "/mascot.jpg";
                  }
                }}
              />
            </div>
          </div>

          {/* Fluid glass card */}
          <div className="w-full rounded-2xl border border-white/10 bg-card/75 backdrop-blur-2xl p-5 shadow-[0_24px_48px_-16px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.08)] space-y-4">
            <div className="space-y-1.5">
              <h3 className="text-sm font-semibold tracking-tight text-foreground">
                You sure you want to do this?
              </h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Instagram runs in an isolated browser — the AI agent cannot see or control this pane. Instagram/Meta still tracks your browsing here.
              </p>
            </div>

            <div className="flex items-center justify-center gap-1.5 text-[11px] text-muted-foreground/80">
              <IconShieldLock size={13} className="text-primary shrink-0" />
              <span>Isolated profile · Zero access to local files</span>
            </div>

            <div className="flex items-center justify-center gap-2 pt-1">
              <Button
                size="sm"
                variant="ghost"
                className="h-8 px-3.5 rounded-xl text-xs text-muted-foreground hover:text-foreground transition-all"
                onClick={() =>
                  window.dispatchEvent(new CustomEvent("sanctum:toggle-feed-pane"))
                }
              >
                Stay focused
              </Button>
              <Button
                size="sm"
                className="h-8 px-4 rounded-xl text-xs font-medium shadow-[0_6px_20px_-4px_hsl(var(--primary)/0.55)] transition-transform active:scale-[0.98]"
                onClick={() => void handleEnable()}
              >
                Yes, open Instagram
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 3. Enabled Feed Pane (Direct Instagram Slot / Attention Pause Overlay)
  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Host-owned slot area */}
      <div ref={slotRef} data-testid="feed-slot" className="relative flex-1 min-h-0 bg-background/60">
        {attention?.state === "PausedAttention" && primaryReason ? (
          <div
            data-testid="feed-paused-card"
            className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center space-y-3 bg-card/95"
          >
            <div className="size-10 rounded-xl bg-amber-500/15 text-amber-400 flex items-center justify-center">
              <IconBell size={20} />
            </div>
            <div className="space-y-1">
              <h4 className="text-sm font-semibold text-foreground">
                Sanctum needs you: {primaryReason.summary}
              </h4>
              <p className="text-xs text-muted-foreground">
                Feed muted and suspended until {attention.reasons.length} pending item(s) are resolved.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                className="rounded-xl text-xs"
                onClick={async () => {
                  await fetch("/v1/feed/attention/resume", { method: "POST" });
                  void refresh();
                }}
              >
                Resume feed
              </Button>
            </div>
          </div>
        ) : attention?.state === "PausedByUser" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center space-y-3 bg-card/95">
            <p className="text-xs text-muted-foreground">Feed paused and suspended.</p>
            <Button
              size="sm"
              className="rounded-xl text-xs"
              onClick={async () => {
                await fetch("/v1/feed/attention/resume", { method: "POST" });
                void refresh();
              }}
            >
              Resume feed
            </Button>
          </div>
        ) : airspaceOccluded ? (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center bg-card/90">
            <p className="text-xs text-muted-foreground">Feed hidden while dialog is open.</p>
          </div>
        ) : (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center">
            <p className="text-[11px] text-muted-foreground">
              Native isolated WebView2 slot ({status.activePreset?.name || "Instagram"}) · Ctrl+Shift+F
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
