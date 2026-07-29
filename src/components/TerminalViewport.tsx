"use client";

import type { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";

interface TerminalViewportProps {
  text: string;
  ariaLabel: string;
}

/**
 * Browser-only ANSI renderer. Input remains on TerminalPanel's explicit,
 * authenticated command form until the native ConPTY supervisor is proven.
 */
export function TerminalViewport({
  text,
  ariaLabel,
}: TerminalViewportProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const latestTextRef = useRef(text);
  const writtenTextRef = useRef("");

  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | undefined;

    void import("@xterm/xterm").then(({ Terminal: XTerm }) => {
      const container = containerRef.current;
      if (disposed || !container) return;
      const terminal = new XTerm({
        cols: 120,
        rows: 36,
        convertEol: true,
        cursorBlink: false,
        disableStdin: true,
        fontFamily:
          '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
        fontSize: 12.5,
        lineHeight: 1.25,
        screenReaderMode: true,
        scrollback: 5_000,
        theme: {
          background: "#111214",
          foreground: "#dddeda",
          cursor: "#8d7fff",
          selectionBackground: "#49415f",
          black: "#111214",
          brightBlack: "#696d76",
        },
      });
      terminalRef.current = terminal;
      terminal.open(container);
      writeTerminalText(terminal, latestTextRef.current, writtenTextRef);

      const resize = () => {
        const width = container.clientWidth;
        const height = container.clientHeight;
        if (width < 20 || height < 20) return;
        terminal.resize(
          Math.max(20, Math.min(500, Math.floor((width - 20) / 7.7))),
          Math.max(5, Math.min(200, Math.floor((height - 16) / 18))),
        );
      };
      observer = new ResizeObserver(resize);
      observer.observe(container);
      resize();
    });

    return () => {
      disposed = true;
      observer?.disconnect();
      terminalRef.current?.dispose();
      terminalRef.current = null;
      writtenTextRef.current = "";
    };
  }, []);

  useEffect(() => {
    latestTextRef.current = text;
    const terminal = terminalRef.current;
    if (terminal) writeTerminalText(terminal, text, writtenTextRef);
  }, [text]);

  return (
    <div
      ref={containerRef}
      className="terminal-viewport"
      role="log"
      aria-live="polite"
      aria-label={ariaLabel}
    />
  );
}

function writeTerminalText(
  terminal: Terminal,
  text: string,
  written: { current: string },
) {
  if (text === written.current) return;
  if (text.startsWith(written.current)) {
    terminal.write(text.slice(written.current.length));
  } else {
    terminal.reset();
    terminal.write(text);
  }
  written.current = text;
}
