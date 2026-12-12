/**
 * AI 平台品牌自绘小图标（全本地内联 SVG，零外部网络请求）。
 *
 * 内置 Claude / ChatGPT / Gemini / DeepSeek / OpenCode 品牌色标识，
 * 自定义平台按 ID 稳定生成柔和品牌色调徽标，深浅主题下均保持清晰对比度。
 */
import { cn } from "@/lib/utils";

interface PlatformIconProps {
  platformId: string;
  platformName: string;
  size?: "sm" | "md";
  className?: string;
}

const CUSTOM_PALETTES = [
  "bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/25",
  "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/25",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/25",
  "bg-sky-500/15 text-sky-700 dark:text-sky-400 border-sky-500/25",
  "bg-violet-500/15 text-violet-700 dark:text-violet-400 border-violet-500/25",
  "bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-400 border-fuchsia-500/25",
] as const;

function hashIndex(input: string, mod: number): number {
  let hash = 0;
  for (let i = 0; i < input.length; i += 1) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return hash % mod;
}

function getMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "AI";
  const first = Array.from(trimmed)[0] ?? "A";
  return /[a-zA-Z0-9]/.test(first) ? trimmed.slice(0, 2).toUpperCase() : first;
}

export function PlatformIcon({
  platformId,
  platformName,
  size = "md",
  className,
}: PlatformIconProps) {
  const key = platformId.trim().toLowerCase();
  const boxClass = size === "sm" ? "h-5 w-5 rounded-md text-[10px]" : "h-6 w-6 rounded-md text-[11px]";
  const svgClass = size === "sm" ? "h-3.5 w-3.5" : "h-4 w-4";

  if (key === "claude") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-[#D97757]/30 bg-[#D97757]/15 text-[#C86442] dark:text-[#E89578]",
          boxClass,
          className,
        )}
      >
        <svg viewBox="0 0 24 24" fill="none" className={svgClass}>
          <path
            d="M12 2.5v19M4.2 7.2l15.6 9.6M19.8 7.2 4.2 16.8M7.5 3.8l9 16.4M16.5 3.8l-9 16.4"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  if (key === "chatgpt" || key === "openai") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-[#10A37F]/30 bg-[#10A37F]/15 text-[#0E8F6F] dark:text-[#34D399]",
          boxClass,
          className,
        )}
      >
        <svg viewBox="0 0 24 24" fill="none" className={svgClass}>
          <circle cx="12" cy="12" r="3.2" stroke="currentColor" strokeWidth="1.9" />
          <path
            d="M12 3.2c2.4 0 4.3 1.7 4.6 4.1 2.2.8 3.6 3 3.2 5.4-.3 2.1-1.9 3.7-3.9 4.2-.8 2.2-3 3.6-5.4 3.2-2.1-.3-3.7-1.9-4.2-3.9-2.2-.8-3.6-3-3.2-5.4.3-2.1 1.9-3.7 3.9-4.2.8-2 2.8-3.4 5-3.4Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  if (key === "gemini") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-[#4E86F8]/30 bg-[#4E86F8]/15 text-[#2F6CE5] dark:text-[#7AA8FF]",
          boxClass,
          className,
        )}
      >
        <svg viewBox="0 0 24 24" fill="currentColor" className={svgClass}>
          <path d="M12 2.2c1.2 5.2 4.6 8.6 9.8 9.8-5.2 1.2-8.6 4.6-9.8 9.8-1.2-5.2-4.6-8.6-9.8-9.8 5.2-1.2 8.6-4.6 9.8-9.8Z" />
        </svg>
      </span>
    );
  }

  if (key === "deepseek") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-[#4D6BFE]/30 bg-[#4D6BFE]/15 text-[#3B56E8] dark:text-[#7D94FF]",
          boxClass,
          className,
        )}
      >
        <svg viewBox="0 0 24 24" fill="none" className={svgClass}>
          <path
            d="M4 13.5c1.8-4.2 5.6-6.5 10.2-5.8 2.6.4 4.8 2 5.8 4.3-1.7 3.8-5.4 6.2-10 5.7-2.6-.3-4.8-1.8-6-4.2Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
          />
          <circle cx="14.5" cy="11.5" r="1.4" fill="currentColor" />
        </svg>
      </span>
    );
  }

  if (key === "opencode") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center border border-slate-500/30 bg-slate-500/15 text-slate-700 dark:text-slate-300",
          boxClass,
          className,
        )}
      >
        <svg viewBox="0 0 24 24" fill="none" className={svgClass}>
          <path
            d="M8.5 7.5 4 12l4.5 4.5M15.5 7.5 20 12l-4.5 4.5M13.5 5.5l-3 13"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </span>
    );
  }

  const palette = CUSTOM_PALETTES[hashIndex(platformId || platformName, CUSTOM_PALETTES.length)] ?? CUSTOM_PALETTES[0];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center border font-semibold leading-none",
        palette,
        boxClass,
        className,
      )}
    >
      {getMonogram(platformName)}
    </span>
  );
}
