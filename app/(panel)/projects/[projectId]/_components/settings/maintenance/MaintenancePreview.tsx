"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Modal } from "@heroui/react";
import { Icon } from "@iconify/react";
import { SheetGrip } from "@/components/ui/SheetGrip";
import { cn } from "@/lib/utils";

export type PreviewDevice = "desktop" | "phone";

const FRAMES: Record<PreviewDevice, { width: number; height: number }> = {
  desktop: { width: 1280, height: 800 },
  phone: { width: 390, height: 844 },
};

/** The tallest a phone preview gets on the settings page. */
const PHONE_MAX_HEIGHT = 540;

/**
 * The page as a visitor gets it, drawn by the function that writes the file
 * nginx serves.
 *
 * In a sandboxed frame with scripts and nothing else: the page's countdown
 * and language run, but it has no origin of its own — a custom page cannot
 * reach the panel's cookies or call its API — and it cannot navigate the
 * panel or open windows. Rendered at the device's real size and scaled down,
 * so the layout is the one a 1280-pixel screen or a phone really gets.
 */
export function MaintenancePreview({
  html,
  device,
  hostname,
  className,
}: {
  html: string;
  device: PreviewDevice;
  hostname: string;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const frame = FRAMES[device];
  const scale = width > 0 ? Math.min(width / frame.width, device === "phone" ? PHONE_MAX_HEIGHT / frame.height : 1, 1) : 0;
  const shownWidth = Math.round(frame.width * scale);
  const shownHeight = Math.round(frame.height * scale);

  return (
    <div ref={box} className={cn("w-full", className)}>
      {scale > 0 && (
        <div
          className={cn(
            "border-border relative mx-auto overflow-hidden border bg-black/5 shadow-sm",
            device === "phone" ? "rounded-[2rem] border-[6px] border-neutral-800 dark:border-neutral-700" : "rounded-[var(--radius)]"
          )}
          style={{ width: shownWidth + (device === "phone" ? 12 : 2) }}
        >
          {device === "desktop" && (
            <div className="border-border bg-surface-secondary flex items-center gap-2 border-b px-3 py-2">
              <span className="flex gap-1.5" aria-hidden>
                <span className="size-2.5 rounded-full bg-[#ff5f57]" />
                <span className="size-2.5 rounded-full bg-[#febc2e]" />
                <span className="size-2.5 rounded-full bg-[#28c840]" />
              </span>
              <span className="bg-background text-muted mx-auto flex min-w-0 max-w-[60%] items-center gap-1.5 truncate rounded-full px-3 py-0.5 font-mono text-[11px]">
                <Icon icon="solar:lock-keyhole-minimalistic-linear" width={11} aria-hidden />
                {hostname}
              </span>
              <span className="w-[42px]" aria-hidden />
            </div>
          )}
          <div className="relative overflow-hidden" style={{ width: shownWidth, height: shownHeight }}>
            <iframe
              title="Anteprima della pagina di manutenzione"
              sandbox="allow-scripts"
              srcDoc={html}
              tabIndex={-1}
              className="pointer-events-none absolute top-0 left-0 border-0"
              style={{ width: frame.width, height: frame.height, transform: `scale(${scale})`, transformOrigin: "0 0" }}
            />
          </div>
          <Button
            variant="secondary"
            size="sm"
            isIconOnly
            aria-label="Anteprima a tutto schermo"
            className="absolute right-2 bottom-2 shadow-sm"
            onPress={() => setFull(true)}
          >
            <Icon icon="solar:maximize-square-minimalistic-linear" width={16} aria-hidden />
          </Button>
        </div>
      )}

      <Modal.Backdrop isOpen={full} onOpenChange={setFull}>
        <Modal.Container>
          <Modal.Dialog className="w-[min(96vw,1400px)] max-w-none">
            <SheetGrip />
            <Modal.Header>
              <Modal.Heading>Anteprima · {hostname}</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              {/* Interactive here: the countdown, the retry button and the links can be tried. */}
              <iframe
                title="Anteprima a tutto schermo della pagina di manutenzione"
                sandbox="allow-scripts"
                srcDoc={html}
                className="border-border h-[72vh] w-full rounded-[var(--radius)] border"
              />
            </Modal.Body>
            <Modal.Footer className="justify-end">
              <Button onPress={() => setFull(false)}>Chiudi</Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </div>
  );
}

/** A value that settles a moment after the last change: the frame reloads once per pause in typing, not per key. */
export function useSettled<T>(value: T, ms = 250): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}
