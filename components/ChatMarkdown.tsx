"use client";

import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { Check, Copy, FileText } from "lucide-react";
import {
  parseMarkdownBlocks,
  parseMarkdownInline,
  type MarkdownInlineNode,
  type MarkdownListBlock,
  type MarkdownTableAlignment,
} from "@/lib/ai/markdown";
import { getMizeClient } from "@/src/client";

export interface ChatMarkdownProps {
  text: string;
  onOpenPage?: (pageId: string) => void;
  className?: string;
}

function renderInlineNodes(
  nodes: MarkdownInlineNode[],
  onOpenPage?: (pageId: string) => void
): ReactNode[] {
  return nodes.map((node, idx) => {
    switch (node.type) {
      case "text":
        return <Fragment key={idx}>{node.text}</Fragment>;
      case "code":
        return (
          <code
            key={idx}
            className="rounded bg-[#f4f3ef] px-1 py-0.5 font-mono text-[0.86em] text-zinc-800 dark:bg-white/[0.08] dark:text-zinc-200"
          >
            {node.text}
          </code>
        );
      case "strong":
        return (
          <strong key={idx} className="font-semibold text-zinc-900 dark:text-white">
            {renderInlineNodes(node.children, onOpenPage)}
          </strong>
        );
      case "em":
        return (
          <em key={idx} className="italic">
            {renderInlineNodes(node.children, onOpenPage)}
          </em>
        );
      case "del":
        return (
          <del key={idx} className="line-through opacity-75">
            {renderInlineNodes(node.children, onOpenPage)}
          </del>
        );
      case "link":
        return (
          <a
            key={idx}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              const openExternal = getMizeClient().openExternalUrl;
              if (openExternal) {
                e.preventDefault();
                void Promise.resolve(openExternal(node.href)).catch((err) => {
                  console.warn("[ChatMarkdown] Failed opening external link:", err);
                });
              }
            }}
            className="break-all text-zinc-900 underline decoration-zinc-400/70 underline-offset-2 transition hover:decoration-zinc-900 dark:text-zinc-100 dark:decoration-zinc-500 dark:hover:decoration-zinc-200"
          >
            {renderInlineNodes(node.label, onOpenPage)}
          </a>
        );
      case "pageRef":
        if (onOpenPage) {
          return (
            <button
              key={idx}
              type="button"
              onClick={() => onOpenPage(node.pageId)}
              className="mx-0.5 inline-flex items-center gap-1 rounded border border-zinc-200/90 bg-[#f7f7f5] px-1.5 py-0.5 align-baseline text-[0.92em] font-medium text-zinc-800 transition hover:border-zinc-300 hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-white/[0.05] dark:text-zinc-200 dark:hover:bg-white/[0.1]"
            >
              <FileText className="h-3 w-3 shrink-0 text-zinc-500 dark:text-zinc-400" strokeWidth={1.85} />
              <span>{node.title}</span>
            </button>
          );
        }
        return (
          <span
            key={idx}
            className="mx-0.5 inline-flex items-center rounded border border-zinc-200/80 bg-[#f7f7f5] px-1.5 py-0.5 text-[0.92em] font-medium text-zinc-800 dark:border-white/[0.08] dark:bg-white/[0.05] dark:text-zinc-200"
          >
            {node.title}
          </span>
        );
    }
  });
}

function renderLines(lines: string[], onOpenPage?: (pageId: string) => void): ReactNode[] {
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {idx > 0 && <br />}
      {renderInlineNodes(parseMarkdownInline(line), onOpenPage)}
    </Fragment>
  ));
}

function FencedCodeBlock({ lang, code }: { lang?: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      })
      .catch((err) => {
        console.warn("[ChatMarkdown] Failed copying code block:", err);
      });
  };

  return (
    <div className="overflow-hidden rounded-lg border border-zinc-200/90 bg-[#f7f7f5] text-zinc-800 dark:border-white/[0.1] dark:bg-[#101013] dark:text-zinc-100">
      <div className="flex items-center justify-between border-b border-zinc-200/80 bg-[#efefec] px-2.5 py-1 text-[10.5px] text-zinc-500 dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-zinc-400">
        <span className="font-mono uppercase tracking-wide">{lang || "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Sao chép đoạn mã"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-zinc-600 transition hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-white/[0.1] dark:hover:text-white"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" strokeWidth={2.2} />
              <span>Đã chép</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" strokeWidth={1.85} />
              <span>Sao chép</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-[11.5px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderListBlock(
  list: MarkdownListBlock,
  key: string | number,
  onOpenPage?: (pageId: string) => void
): ReactNode {
  const hasTasks = !list.ordered && list.items.some((item) => item.checked !== undefined);
  const Tag = list.ordered ? "ol" : "ul";
  const listClass = list.ordered
    ? "list-decimal space-y-1 pl-4"
    : hasTasks
      ? "list-none space-y-1 pl-0.5"
      : "list-disc space-y-1 pl-4";

  return (
    <Tag
      key={key}
      {...(list.ordered && list.start !== undefined ? { start: list.start } : {})}
      className={listClass}
    >
      {list.items.map((item, idx) => (
        <li key={idx} className="break-words">
          <div className={item.checked !== undefined ? "flex items-start gap-1.5" : undefined}>
            {item.checked !== undefined && (
              <span
                aria-hidden="true"
                className={`mt-1 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px] ${
                  item.checked
                    ? "border-emerald-600 bg-emerald-600 text-white"
                    : "border-zinc-400/80 bg-white dark:border-zinc-500 dark:bg-transparent"
                }`}
              >
                {item.checked ? <Check className="h-2.5 w-2.5" strokeWidth={2.5} /> : null}
              </span>
            )}
            <span className={item.checked ? "line-through opacity-75" : undefined}>
              {renderLines(item.text.split("\n"), onOpenPage)}
            </span>
          </div>
          {item.children.map((child, childIdx) =>
            renderListBlock(child, `${idx}-${childIdx}`, onOpenPage)
          )}
        </li>
      ))}
    </Tag>
  );
}

function alignClass(alignment: MarkdownTableAlignment): string {
  if (alignment === "center") return "text-center";
  if (alignment === "right") return "text-right";
  return "text-left";
}

const HEADING_CLASSES: Record<1 | 2 | 3 | 4, string> = {
  1: "text-[14px] font-semibold text-zinc-900 dark:text-white",
  2: "text-[13.5px] font-semibold text-zinc-900 dark:text-white",
  3: "text-[13px] font-semibold text-zinc-900 dark:text-zinc-100",
  4: "text-[12.5px] font-semibold text-zinc-800 dark:text-zinc-100",
};

/** Renders sanitized Markdown AST into styled React nodes without `dangerouslySetInnerHTML`. */
export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  onOpenPage,
  className,
}: ChatMarkdownProps) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  if (blocks.length === 0) return null;

  return (
    <div className={`space-y-2.5 break-words leading-[1.68] ${className ?? ""}`}>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const HeadingTag = `h${block.level}` as const;
            return (
              <HeadingTag key={idx} className={HEADING_CLASSES[block.level]}>
                {renderInlineNodes(parseMarkdownInline(block.text), onOpenPage)}
              </HeadingTag>
            );
          }
          case "paragraph":
            return (
              <p key={idx} className="break-words">
                {renderLines(block.lines, onOpenPage)}
              </p>
            );
          case "code":
            return <FencedCodeBlock key={idx} lang={block.lang} code={block.code} />;
          case "blockquote":
            return (
              <blockquote
                key={idx}
                className="space-y-1 border-l-2 border-zinc-300 pl-3 text-zinc-600 dark:border-zinc-600 dark:text-zinc-400"
              >
                {renderLines(block.lines, onOpenPage)}
              </blockquote>
            );
          case "hr":
            return <hr key={idx} className="border-zinc-200/80 dark:border-white/[0.08]" />;
          case "list":
            return renderListBlock(block, idx, onOpenPage);
          case "table":
            return (
              <div
                key={idx}
                className="overflow-x-auto rounded-lg border border-zinc-200/80 dark:border-white/[0.08]"
              >
                <table className="w-full border-collapse text-[12px]">
                  <thead className="bg-[#f7f7f5] dark:bg-white/[0.04]">
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={hIdx}
                          className={`border-b border-zinc-200/80 px-2.5 py-1.5 font-semibold text-zinc-800 dark:border-white/[0.08] dark:text-zinc-100 ${alignClass(
                            block.alignments[hIdx] ?? null
                          )}`}
                        >
                          {renderInlineNodes(parseMarkdownInline(header), onOpenPage)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={rIdx}
                        className="border-b border-zinc-200/60 last:border-b-0 dark:border-white/[0.06]"
                      >
                        {row.map((cell, cIdx) => (
                          <td
                            key={cIdx}
                            className={`px-2.5 py-1.5 text-zinc-700 dark:text-zinc-200 ${alignClass(
                              block.alignments[cIdx] ?? null
                            )}`}
                          >
                            {renderInlineNodes(parseMarkdownInline(cell), onOpenPage)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
        }
      })}
    </div>
  );
});
