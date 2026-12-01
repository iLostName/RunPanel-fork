"use client";

import { useId, useRef, useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { LOGO_MAX, isValidLogo, normalizeHex } from "@/lib/maintenance-page";

/**
 * A colour: the system picker, and the hex beside it for whoever has the
 * brand's exact value. What is typed counts once it is a whole colour; leaving
 * the field puts back the colour in force.
 */
export function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (hex: string) => void }) {
  const id = useId();
  const [typed, setTyped] = useState(value);
  // Follow the value when it changes from outside (a preset, a reset), not while typing.
  const [synced, setSynced] = useState(value);
  if (value !== synced) {
    setSynced(value);
    setTyped(value);
  }

  return (
    <div className="min-w-0">
      <label htmlFor={id} className="text-muted mb-1 block text-sm font-medium">
        {label}
      </label>
      <div className="border-border bg-background focus-within:border-accent/60 flex items-center gap-2 rounded-[var(--radius)] border p-1 pr-2.5">
        <input
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value.toLowerCase())}
          aria-label={`${label}: scegli il colore`}
          className="size-8 shrink-0 cursor-pointer rounded-[calc(var(--radius)-3px)] border-0 bg-transparent p-0 [&::-moz-color-swatch]:rounded-[calc(var(--radius)-3px)] [&::-moz-color-swatch]:border-0 [&::-webkit-color-swatch]:rounded-[calc(var(--radius)-3px)] [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0"
        />
        <input
          id={id}
          value={typed}
          maxLength={7}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          onChange={(event) => {
            setTyped(event.target.value);
            const hex = normalizeHex(event.target.value);
            if (hex) onChange(hex);
          }}
          onBlur={() => setTyped(value)}
          className="text-foreground min-w-0 flex-1 bg-transparent font-mono text-sm uppercase outline-none"
        />
      </div>
    </div>
  );
}

/** Raster logos are redrawn at most this big: three times what the page shows, for sharp phones. */
const LOGO_BOX = { width: 720, height: 240 };
/** What is read at all, before any redrawing: a photo straight off a camera is not a logo. */
const LOGO_FILE_MAX = 8 * 1024 * 1024;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Non riesco a leggere il file."));
    reader.readAsDataURL(file);
  });
}

/**
 * The logo as the page carries it: inside the file nginx serves, since a
 * site that does not answer cannot serve the image either. An SVG goes in as
 * it is; anything else is redrawn small and saved as WebP, PNG where WebP is
 * not available, so it costs every visitor a few kilobytes at most.
 */
async function logoDataUrl(file: File): Promise<string> {
  if (file.size > LOGO_FILE_MAX) throw new Error("Il file è troppo grande per un logo: usane uno sotto gli 8 MB.");
  if (file.type === "image/svg+xml") {
    const url = await readAsDataUrl(file);
    if (url.length > LOGO_MAX) throw new Error("Questo SVG è troppo pesante: semplificalo, o carica un PNG.");
    if (!isValidLogo(url)) throw new Error("Non riesco a leggere questo SVG.");
    return url;
  }
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error("Il logo deve essere un'immagine PNG, JPEG, WebP, GIF o SVG.");

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("Non riesco a leggere questa immagine.");
  }
  const scale = Math.min(1, LOGO_BOX.width / bitmap.width, LOGO_BOX.height / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Il browser non riesce a ridimensionare l'immagine.");
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  for (const [type, quality] of [
    ["image/webp", 0.92],
    ["image/webp", 0.8],
    ["image/png", undefined],
  ] as const) {
    const url = canvas.toDataURL(type, quality);
    // A browser without WebP hands back a PNG instead: checked, not assumed.
    if (url.startsWith(`data:${type};base64,`) && url.length <= LOGO_MAX && isValidLogo(url)) return url;
  }
  throw new Error("Il logo resta troppo pesante anche ridotto: usane uno più semplice.");
}

export function LogoField({
  value,
  onChange,
  onError,
}: {
  value: string | null;
  onChange: (logo: string | null) => void;
  onError: (message: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function pick(file: File) {
    setBusy(true);
    try {
      onChange(await logoDataUrl(file));
    } catch (err) {
      onError(err instanceof Error ? err.message : "Logo non caricato.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3">
      {/* A checkerboard, so a transparent logo shows its edges. */}
      <div className="border-border flex h-16 w-44 shrink-0 items-center justify-center rounded-[var(--radius)] border bg-[conic-gradient(var(--color-default)_25%,transparent_0_50%,var(--color-default)_0_75%,transparent_0)] bg-[length:14px_14px]">
        {value ? (
          // eslint-disable-next-line @next/next/no-img-element -- a data: URI the owner just picked, not an asset to optimise
          <img src={value} alt="Logo scelto" className="max-h-12 max-w-[10rem] object-contain" />
        ) : (
          <span className="text-muted text-meta">Nessun logo</span>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" isPending={busy} onPress={() => input.current?.click()}>
          <Icon icon="solar:upload-minimalistic-linear" width={15} aria-hidden />
          {value ? "Cambia logo" : "Carica un logo"}
        </Button>
        {value && (
          <Button variant="ghost" size="sm" onPress={() => onChange(null)}>
            Rimuovi
          </Button>
        )}
      </div>
      <input
        ref={input}
        type="file"
        hidden
        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void pick(file);
        }}
      />
    </div>
  );
}
