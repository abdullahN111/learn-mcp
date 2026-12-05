import { useEffect, useRef, useState } from "react";
import { App, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

export interface ToolResultPayload {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export function extractPayload<T>(result: ToolResultPayload | null | undefined): T | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as T;
  }
  const textBlock = result.content?.find((c) => c.type === "text" && typeof c.text === "string");
  if (!textBlock?.text) return null;
  try {
    return JSON.parse(textBlock.text) as T;
  } catch {
    // Fallback: try extracting the last JSON object block if text had a prefix
    const start = textBlock.text.indexOf("{");
    const end = textBlock.text.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(textBlock.text.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function extractErrorMessage(result: ToolResultPayload | null | undefined): string {
  const textBlock = result?.content?.find((c) => c.type === "text" && typeof c.text === "string");
  return textBlock?.text || "An unexpected error occurred.";
}

export function formatCurrency(value: number | string | null | undefined): string {
  const num = Number(value ?? 0);
  if (Number.isNaN(num)) return "$0.00";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  }).format(d);
}

export function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export interface UseMcpAppResult<T> {
  app: App | null;
  data: T | null;
  setData: React.Dispatch<React.SetStateAction<T | null>>;
  loading: boolean;
  error: string | null;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  superseded: boolean;
  connected: boolean;
  safeArea: { top: number; right: number; bottom: number; left: number };
}

export function useMcpApp<T>(widgetName: string, channelName: string): UseMcpAppResult<T> {
  const appRef = useRef<App | null>(null);
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [superseded, setSuperseded] = useState<boolean>(false);
  const [connected, setConnected] = useState<boolean>(false);
  const [safeArea, setSafeArea] = useState({ top: 0, right: 0, bottom: 0, left: 0 });

  useEffect(() => {
    let mounted = true;
    const seq = Date.now() + Math.random();
    let bc: BroadcastChannel | null = null;

    try {
      if (typeof BroadcastChannel !== "undefined") {
        bc = new BroadcastChannel(channelName);
        bc.onmessage = (e) => {
          if (e.data?.seq > seq && mounted) {
            setSuperseded(true);
          }
        };
        bc.postMessage({ seq });
      }
    } catch {
      // BroadcastChannel may be unavailable in some sandboxed origins
    }

    const app = new App(
      { name: widgetName, version: "1.0.0" },
      {},
      { autoResize: true }
    );
    appRef.current = app;

    const applyHostContext = (ctx: any) => {
      if (!ctx) return;
      const isDark = ctx.theme === "dark";
      document.documentElement.classList.toggle("dark", isDark);
      document.documentElement.style.colorScheme = isDark ? "dark" : "light";
      if (ctx.styles?.variables) {
        try {
          applyHostStyleVariables(ctx.styles.variables);
        } catch {
          // Ignore if host style variables have unexpected shape
        }
      }
      if (ctx.safeAreaInsets && mounted) {
        setSafeArea({
          top: Number(ctx.safeAreaInsets.top || 0),
          right: Number(ctx.safeAreaInsets.right || 0),
          bottom: Number(ctx.safeAreaInsets.bottom || 0),
          left: Number(ctx.safeAreaInsets.left || 0),
        });
      }
    };

    app.onhostcontextchanged = applyHostContext;

    app.ontoolinputpartial = () => {
      if (mounted) {
        setLoading(true);
        setError(null);
      }
    };

    app.ontoolcancelled = () => {
      if (mounted) {
        setLoading(false);
        setError("Tool call was cancelled.");
      }
    };

    app.ontoolresult = (result: any) => {
      if (!mounted) return;
      setLoading(false);
      if (result?.isError) {
        setError(extractErrorMessage(result));
        return;
      }
      const parsed = extractPayload<T>(result);
      if (parsed) {
        setData(parsed);
        setError(null);
      } else {
        setError("Received an unrecognized payload from the server.");
      }
    };

    (async () => {
      try {
        await app.connect();
        if (!mounted) return;
        setConnected(true);
        applyHostContext(app.getHostContext());
      } catch (err: any) {
        if (mounted) {
          setLoading(false);
          setError(err?.message || "Failed to connect widget to host.");
        }
      }
    })();

    return () => {
      mounted = false;
      try {
        bc?.close();
      } catch {}
    };
  }, [widgetName, channelName]);

  return {
    app: appRef.current,
    data,
    setData,
    loading,
    error,
    setError,
    superseded,
    connected,
    safeArea,
  };
}

export function useMcpWidget<T>(widgetName: string) {
  const res = useMcpApp<T>(widgetName, widgetName.toLowerCase().replace(/\s+/g, "-"));
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    typeof document !== "undefined" && document.documentElement.classList.contains("dark") ? "dark" : "light"
  );

  useEffect(() => {
    const obs = new MutationObserver(() => {
      setTheme(document.documentElement.classList.contains("dark") ? "dark" : "light");
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);

  return { ...res, theme };
}

export function cardStyle(dark: boolean): React.CSSProperties {
  return {
    background: dark ? "#111827" : "#ffffff",
    border: `1px solid ${dark ? "#374151" : "#e5e7eb"}`,
    borderRadius: 10,
    padding: 14,
  };
}

export function badgeStyle(kind: "ok" | "warn" | "err"): React.CSSProperties {
  const styles = {
    ok: { background: "#dcfce7", color: "#166534" },
    warn: { background: "#fef3c7", color: "#92400e" },
    err: { background: "#fee2e2", color: "#991b1b" },
  }[kind];
  return {
    ...styles,
    display: "inline-block",
    padding: "2px 8px",
    borderRadius: 999,
    fontSize: 11,
    fontWeight: 700,
  };
}

export function buttonStyle(dark: boolean, primary = false): React.CSSProperties {
  return {
    padding: "6px 10px",
    borderRadius: 6,
    border: primary ? "1px solid #2563eb" : `1px solid ${dark ? "#4b5563" : "#d1d5db"}`,
    background: primary ? "#2563eb" : dark ? "#1f2937" : "#f9fafb",
    color: primary ? "#ffffff" : dark ? "#f3f4f6" : "#111827",
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer",
  };
}
